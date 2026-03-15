/**
 * ─── How to get a Discord Bot Token ──────────────────────────────────────────
 *
 * 1. Go to https://discord.com/developers/applications
 * 2. Click "New Application" → give it a name (e.g. "ClewMind")
 * 3. In the left sidebar click "Bot" → "Add Bot" → confirm
 * 4. Under "TOKEN" click "Reset Token" and copy it → paste into .env as DISCORD_BOT_TOKEN
 * 5. Scroll down to "Privileged Gateway Intents" and enable:
 *      ✅ SERVER MEMBERS INTENT
 *      ✅ MESSAGE CONTENT INTENT   ← required to read message text
 * 6. In the left sidebar click "OAuth2" → "URL Generator"
 *    Scopes: ✅ bot  ✅ applications.commands
 *    Bot Permissions: ✅ Read Messages/View Channels  ✅ Send Messages
 *                     ✅ Send Messages in Threads  ✅ Attach Files
 *                     ✅ Read Message History  ✅ Use Slash Commands
 * 7. Copy the generated URL, open it in your browser, and invite the bot to your server.
 */

import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  REST,
  Routes,
  SlashCommandBuilder,
  ActivityType,
  AttachmentBuilder,
  ChannelType,
  type Message,
  type Interaction,
  type ChatInputCommandInteraction,
  type TextBasedChannel,
} from 'discord.js'
import type { ChannelAdapter, IncomingMessage, OutgoingMessage } from '../types.js'

// ─── Types ─────────────────────────────────────────────────────────────────────

type OnMessageCallback = (message: IncomingMessage) => Promise<OutgoingMessage>
type PassiveCallback   = (teamId: string, userId: string, userName: string, content: string) => void

const BOT_PREFIX = process.env.DISCORD_PREFIX ?? '!'

// ─── Discord Adapter ───────────────────────────────────────────────────────────

export class DiscordAdapter implements ChannelAdapter {
  readonly name = 'discord' as const

  private token: string
  private onMessage: OnMessageCallback
  private onPassive: PassiveCallback
  private client: Client
  private defaultLanguage: string

  // Cache last-used channel per guild (for reminder pushes etc.)
  private guildChannels: Map<string, TextBasedChannel> = new Map()
  // Cache DM channel per userId
  private dmChannels: Map<string, TextBasedChannel> = new Map()

  constructor(token: string, onMessage: OnMessageCallback, onPassive: PassiveCallback, defaultLanguage = 'en') {
    this.token           = token
    this.onMessage       = onMessage
    this.onPassive       = onPassive
    this.defaultLanguage = defaultLanguage

    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,   // Privileged — must be enabled in Dev Portal
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.GuildMembers,
      ],
      partials: [
        Partials.Channel,   // Required for DM channels
        Partials.Message,   // Required for uncached messages
      ],
    })
  }

  // ─── Lifecycle ───────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    this.client.once(Events.ClientReady, async (ready) => {
      console.log(`[Discord] Logged in as ${ready.user.tag}`)
      ready.user.setPresence({
        activities: [{ name: `/help | ask me anything`, type: ActivityType.Listening }],
        status: 'online',
      })
      await this.registerSlashCommands(ready.user.id)
    })

    this.client.on(Events.MessageCreate, (msg) => {
      this.handleMessage(msg).catch((err) =>
        console.error('[Discord] handleMessage error:', err))
    })

    this.client.on(Events.InteractionCreate, (interaction) => {
      this.handleInteraction(interaction).catch((err) =>
        console.error('[Discord] interaction error:', err))
    })

    // Log disconnections — discord.js auto-reconnects
    this.client.on(Events.ShardDisconnect, (_, shardId) => {
      console.warn(`[Discord] Shard ${shardId} disconnected — will auto-reconnect`)
    })
    this.client.on(Events.ShardReconnecting, (shardId) => {
      console.log(`[Discord] Shard ${shardId} reconnecting…`)
    })
    this.client.on(Events.ShardResume, (shardId) => {
      console.log(`[Discord] Shard ${shardId} resumed`)
    })

    await this.client.login(this.token)
  }

  async stop(): Promise<void> {
    console.log('[Discord] Stopping adapter…')
    this.client.destroy()
  }

  // ─── Push send (used by reminders / external callers) ────────────────────────

  async send(teamId: string, userId: string, message: OutgoingMessage): Promise<void> {
    // Try DM channel first (userId), then last-known guild channel (teamId)
    const channel = this.dmChannels.get(userId) ?? this.guildChannels.get(teamId)
    if (!channel) {
      console.warn(`[Discord] send(): no cached channel for team=${teamId} user=${userId}`)
      return
    }
    await this.sendToChannel(channel, message)
  }

  // ─── Message handler ─────────────────────────────────────────────────────────

  private async handleMessage(msg: Message): Promise<void> {
    // Never process own messages (prevent infinite loops)
    if (msg.author.bot) return
    // Ignore system messages
    if (!msg.author.id) return

    const isDM      = msg.channel.type === ChannelType.DM
    const teamId    = msg.guildId ?? `dm-${msg.author.id}`
    const userId    = msg.author.id
    const userName  = msg.member?.displayName ?? msg.author.username

    // ── Cache the channel so push-send works later ──────────────────────────
    if (isDM) {
      this.dmChannels.set(userId, msg.channel as TextBasedChannel)
    } else if (msg.guildId) {
      this.guildChannels.set(msg.guildId, msg.channel as TextBasedChannel)
    }

    // ── Passive memory extraction — runs on EVERY visible message ───────────
    // Skip very short messages and commands
    if (msg.content.trim().length >= 10 && !msg.content.startsWith('/')) {
      this.onPassive(teamId, userId, userName, msg.content)
    }

    // ── Determine if the bot should actively respond ────────────────────────
    const botId      = this.client.user!.id
    const mentioned  = msg.mentions.has(botId)
    const hasPrefix  = msg.content.startsWith(BOT_PREFIX)
    const isReplyToBot = msg.reference?.messageId
      ? await this.isReplyToBot(msg)
      : false

    const shouldRespond = isDM || mentioned || hasPrefix || isReplyToBot
    if (!shouldRespond) return

    // ── Strip bot mention and prefix from content ───────────────────────────
    let content = msg.content
      .replace(new RegExp(`<@!?${botId}>`, 'g'), '')
      .trim()
    if (hasPrefix) content = content.slice(BOT_PREFIX.length).trim()
    if (!content && msg.attachments.size === 0) return  // nothing to process

    // ── Detect voice attachment (Discord voice messages are audio/ogg) ──────
    let isVoice  = false
    let voiceFile: Buffer | undefined

    const voiceAttachment = [...msg.attachments.values()].find(
      (att) => att.contentType?.startsWith('audio/'),
    )

    if (voiceAttachment) {
      try {
        const res  = await fetch(voiceAttachment.url)
        const arr  = await res.arrayBuffer()
        voiceFile  = Buffer.from(arr)
        isVoice    = true
        if (!content) content = '[voice message]'
        console.log(`[Discord] Voice attachment: ${voiceAttachment.name} (${voiceFile.length} bytes)`)
      } catch (err) {
        console.error('[Discord] Failed to download voice attachment:', (err as Error).message)
      }
    }

    const incoming: IncomingMessage = {
      channelType: 'discord',
      teamId,
      userId,
      userName,
      content,
      isVoice,
      voiceFile,
      language: this.defaultLanguage,
      rawEvent: msg,
    }

    console.log(`[Discord] ${isDM ? 'DM' : msg.guild?.name} | ${userName}: ${content.slice(0, 80)}`)

    // ── Send typing indicator while we process ──────────────────────────────
    if ('sendTyping' in msg.channel) {
      msg.channel.sendTyping().catch(() => {})
    }

    try {
      const reply = await this.onMessage(incoming)
      await this.sendReply(msg, reply)
    } catch (err) {
      console.error('[Discord] onMessage error:', err)
      await msg.reply('Sorry, I ran into an error. Please try again.').catch(() => {})
    }
  }

  // ─── Interaction (slash command) handler ─────────────────────────────────────

  private async handleInteraction(interaction: Interaction): Promise<void> {
    if (!interaction.isChatInputCommand()) return

    const cmd       = interaction as ChatInputCommandInteraction
    const teamId    = cmd.guildId ?? `dm-${cmd.user.id}`
    const userId    = cmd.user.id
    const userName  = cmd.member
      ? (cmd.member as { displayName?: string }).displayName ?? cmd.user.username
      : cmd.user.username

    // Fake an IncomingMessage so the engine's handleCommand can process it
    const incoming: IncomingMessage = {
      channelType: 'discord',
      teamId,
      userId,
      userName,
      content: `/${cmd.commandName}`,
      isVoice: false,
      language: this.defaultLanguage,
      rawEvent: cmd,
    }

    await cmd.deferReply()

    try {
      const reply = await this.onMessage(incoming)
      await cmd.editReply(
        reply.text.length > 2000
          ? reply.text.slice(0, 1997) + '…'
          : reply.text,
      )
    } catch (err) {
      console.error('[Discord] slash command error:', err)
      await cmd.editReply('Something went wrong. Please try again.').catch(() => {})
    }
  }

  // ─── Slash command registration ───────────────────────────────────────────────

  private async registerSlashCommands(clientId: string): Promise<void> {
    const commands = [
      new SlashCommandBuilder()
        .setName('team')
        .setDescription('Show team members and recent activity'),
      new SlashCommandBuilder()
        .setName('memory')
        .setDescription('Show what ClewMind remembers about your team'),
      new SlashCommandBuilder()
        .setName('help')
        .setDescription('List ClewMind commands and features'),
    ].map((cmd) => cmd.toJSON())

    const rest = new REST({ version: '10' }).setToken(this.token)
    try {
      await rest.put(Routes.applicationCommands(clientId), { body: commands })
      console.log('[Discord] Global slash commands registered (/team, /memory, /help)')
    } catch (err) {
      console.error('[Discord] Failed to register slash commands:', (err as Error).message)
    }
  }

  // ─── Send helpers ─────────────────────────────────────────────────────────────

  /** Reply to a Discord message with text and optional voice attachment. */
  private async sendReply(original: Message, reply: OutgoingMessage): Promise<void> {
    const text = reply.text.length > 2000 ? reply.text.slice(0, 1997) + '…' : reply.text

    if (reply.voiceFile && reply.voiceFile.length > 0) {
      const attachment = new AttachmentBuilder(reply.voiceFile, { name: 'reply.mp3' })
      await original.reply({ content: text, files: [attachment] })
    } else {
      await original.reply(text)
    }
  }

  /** Send to a cached channel (for push notifications e.g. reminders). */
  private async sendToChannel(channel: TextBasedChannel, reply: OutgoingMessage): Promise<void> {
    const text = reply.text.length > 2000 ? reply.text.slice(0, 1997) + '…' : reply.text

    if (reply.voiceFile && reply.voiceFile.length > 0) {
      const attachment = new AttachmentBuilder(reply.voiceFile, { name: 'reply.mp3' })
      await (channel as any).send({ content: text, files: [attachment] })
    } else {
      await (channel as any).send(text)
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────────

  /** Check if a message is a reply to one of the bot's own messages. */
  private async isReplyToBot(msg: Message): Promise<boolean> {
    if (!msg.reference?.messageId) return false
    try {
      const referenced = await msg.channel.messages.fetch(msg.reference.messageId)
      return referenced.author.id === this.client.user?.id
    } catch {
      return false  // message not cached / deleted
    }
  }
}
