import { join } from 'path'
import type {
  AppConfig,
  IncomingMessage,
  OutgoingMessage,
  ChannelAdapter,
  Skill,
  SkillContext,
} from '../types.js'
import { LLM } from './llm.js'
import { MemoryStore } from './memory.js'
import { Voice, isVoiceSupported } from './voice.js'
import { WebAdapter } from '../channels/web.js'
import { DiscordAdapter } from '../channels/discord.js'
import { WhatsAppAdapter } from '../channels/whatsapp.js'
import { RemindersSkill } from '../skills/reminders/index.js'
import { NotesSkill } from '../skills/notes/index.js'
import { WebSearchSkill } from '../skills/websearch/index.js'

// ─── Config loader ─────────────────────────────────────────────────────────────

export function loadConfig(): AppConfig {
  return {
    groqApiKey: process.env.GROQ_API_KEY ?? '',
    openrouterApiKey: process.env.OPENROUTER_API_KEY,
    discordBotToken: process.env.DISCORD_BOT_TOKEN,
    defaultLanguage: process.env.DEFAULT_LANGUAGE ?? 'en',
    voiceEnabled: process.env.VOICE_ENABLED !== 'false',
    dataDir: process.env.DATA_DIR ?? './data',
    webPort: parseInt(process.env.WEB_PORT ?? '3000', 10),
  }
}

// ─── Main Engine ───────────────────────────────────────────────────────────────

type Turn = { role: 'user' | 'assistant'; content: string }

const MAX_HISTORY_TURNS = 20  // pairs kept in RAM per session

export class Engine {
  private config: AppConfig
  private channels: ChannelAdapter[] = []
  private llm: LLM
  private memory: MemoryStore
  private voice: Voice
  private skills: Skill[] = []

  // Per-session turn history: `${teamId}:${userId}` → Turn[]
  private histories: Map<string, Turn[]> = new Map()

  constructor(config: AppConfig) {
    this.config = config
    this.llm    = new LLM(config)
    this.memory = new MemoryStore(config.dataDir)
    this.voice  = new Voice(config.groqApiKey, config.defaultLanguage)
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    console.log('Starting clewmind engine...')

    this.loadSkills()

    // Web channel — always on
    const web = new WebAdapter(this.config.webPort, (msg) => this.processMessage(msg))
    this.channels.push(web)

    // Discord — enabled when DISCORD_BOT_TOKEN is set
    if (this.config.discordBotToken) {
      const discord = new DiscordAdapter(
        this.config.discordBotToken,
        (msg) => this.processMessage(msg),
        (teamId, userId, userName, content) => this.passiveExtract(teamId, userId, userName, content),
        this.config.defaultLanguage,
      )
      this.channels.push(discord)
    }

    // WhatsApp — enabled when WHATSAPP_SESSION_NAME is set
    if (process.env.WHATSAPP_SESSION_NAME) {
      const authDir = join(this.config.dataDir, 'whatsapp-auth')
      const wa = new WhatsAppAdapter(
        authDir,
        this.config.defaultLanguage,
        (msg) => this.processMessage(msg),
        (teamId, userId, userName, content) => this.passiveExtract(teamId, userId, userName, content),
      )
      this.channels.push(wa)
    }

    for (const ch of this.channels) await ch.start()

    const voiceStatus = isVoiceSupported() ? 'on' : 'off (edge-tts missing)'
    console.log(
      `clewmind running | channels: ${this.channels.map((c) => c.name).join(', ')} | ` +
      `skills: ${this.skills.map((s) => s.name).join(', ')} | voice: ${voiceStatus}`,
    )
  }

  async stop(): Promise<void> {
    for (const ch of this.channels) await ch.stop()
  }

  /**
   * Called by channels for messages the bot can see but shouldn't reply to.
   * Silently registers the member and runs background fact extraction.
   */
  passiveExtract(teamId: string, userId: string, userName: string, content: string): void {
    this.memory.addMember(teamId, userId, userName)
    this.memory
      .extractFactsFromMessage(teamId, userId, userName, content,
        (prompt) => this.llm.quickExtract(prompt))
      .catch(() => {})
  }

  // ─── Core pipeline ─────────────────────────────────────────────────────────

  async processMessage(msg: IncomingMessage): Promise<OutgoingMessage> {
    // ── Step 1: Handle slash commands before anything else ──────────────────
    const cmdReply = await this.handleCommand(msg)
    if (cmdReply) return cmdReply

    // ── Step 2: Voice transcription ─────────────────────────────────────────
    if (msg.isVoice && msg.voiceFile && msg.voiceFile.length > 0) {
      try {
        const ext        = msg.channelType === 'web' ? 'webm' : 'ogg'
        const transcript = await this.voice.transcribeVoice(msg.voiceFile, ext)
        msg.content  = transcript.text
        msg.language = transcript.language
        console.log(`[VOICE] ${msg.userName} spoke in ${transcript.language}: ${transcript.text}`)
      } catch (err) {
        console.error('[VOICE] Transcription failed:', (err as Error).message)
        return {
          text: 'Sorry, I could not understand the voice message.',
          language: msg.language ?? this.config.defaultLanguage,
        }
      }
    } else {
      msg.language ??= this.config.defaultLanguage
    }

    const { teamId, userId, userName, content } = msg
    const lang = msg.language!

    // ── Step 3: Register member ──────────────────────────────────────────────
    this.memory.addMember(teamId, userId, userName)

    // ── Step 4: Try skills ───────────────────────────────────────────────────
    const teamMem  = this.memory.getOrCreateTeam(teamId)
    const skillCtx: SkillContext = { teamId, userId, userName, language: lang, memory: teamMem }
    const matched  = this.skills.find((s) => s.canHandle(content, skillCtx))

    let replyText: string

    if (matched) {
      try {
        replyText = await matched.execute(content, skillCtx)
      } catch (err) {
        console.error(`[Skill:${matched.name}] Error:`, (err as Error).message)
        replyText = `Sorry, the ${matched.name} skill ran into a problem.`
      }
    } else {
      // ── Steps 5–7: Memory context → system prompt → LLM ──────────────────
      const memoryContext = this.memory.getContextForPrompt(teamId, userId, content)
      const systemPrompt  = this.buildSystemPrompt(userName, lang, memoryContext, msg.isVoice)
      const sessionKey    = `${teamId}:${userId}`

      if (!this.histories.has(sessionKey)) this.histories.set(sessionKey, [])
      const history = this.histories.get(sessionKey)!

      replyText = await this.llm.chat(systemPrompt, content, { history })

      // Append turn and keep bounded
      history.push({ role: 'user',      content })
      history.push({ role: 'assistant', content: replyText })
      if (history.length > MAX_HISTORY_TURNS * 2) history.splice(0, 2)
    }

    // ── Step 8: Async fact extraction (fire-and-forget) ──────────────────────
    this.memory
      .extractFactsFromMessage(teamId, userId, userName, content,
        (prompt) => this.llm.quickExtract(prompt))
      .catch(() => {/* already logged inside memory.ts */})

    // ── Step 9: TTS if voice message ─────────────────────────────────────────
    let voiceFile: Buffer | undefined
    if (msg.isVoice && isVoiceSupported()) {
      try {
        const buf = await this.voice.synthesizeSpeech(replyText, lang)
        if (buf.length > 0) voiceFile = buf
      } catch (err) {
        console.warn('[VOICE] TTS failed:', (err as Error).message)
      }
    }

    // ── Step 10: Return ──────────────────────────────────────────────────────
    return { text: replyText, voiceFile, language: lang }
  }

  // ─── Command handler ───────────────────────────────────────────────────────

  async handleCommand(msg: IncomingMessage): Promise<OutgoingMessage | null> {
    const raw = msg.content.trim()
    if (!raw.startsWith('/')) return null

    const lang = msg.language ?? this.config.defaultLanguage
    const { teamId, userId, userName } = msg

    const spaceIdx = raw.indexOf(' ')
    const cmd  = (spaceIdx === -1 ? raw : raw.slice(0, spaceIdx)).toLowerCase()
    const args = spaceIdx === -1 ? '' : raw.slice(spaceIdx + 1).trim()

    let text: string

    switch (cmd) {
      // ── /start ─────────────────────────────────────────────────────────────
      case '/start':
      case '/hello':
        text =
          `👋 Hi ${userName}! I'm ClewMind — your AI team assistant.\n\n` +
          `I remember things your team tells me so everyone stays in the loop.\n\n` +
          `Try asking me anything, or use:\n` +
          `/help — list all commands\n` +
          `/team — see your team members\n` +
          `/memory — see what I remember`
        break

      // ── /help ──────────────────────────────────────────────────────────────
      case '/help':
        text =
          `📋 Commands:\n` +
          `/start — welcome message\n` +
          `/team — team members & recent activity\n` +
          `/memory — show what I remember for your team\n` +
          `/forget <text> — delete your facts matching that text\n` +
          `/private <message> — chat privately (not stored in shared memory)\n` +
          `/help — this list\n\n` +
          `Active skills: ${this.skills.map((s) => s.name).join(', ') || 'none'}`
        break

      // ── /team ──────────────────────────────────────────────────────────────
      case '/team':
        this.memory.addMember(teamId, userId, userName)
        text = this.memory.getTeamSummary(teamId)
        break

      // ── /memory ────────────────────────────────────────────────────────────
      case '/memory': {
        const teamMem = this.memory.getOrCreateTeam(teamId)
        const now     = Date.now()

        const visible = teamMem.facts
          .filter((f) => {
            if (f.expiresAt && new Date(f.expiresAt).getTime() < now) return false
            return f.scope === 'shared' || f.addedBy === userId
          })
          .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
          .slice(0, 20)

        if (visible.length === 0) {
          text = "🧠 No memories yet. Start chatting and I'll remember what matters!"
        } else {
          const lines = [`🧠 Team memories (${visible.length}):\n`]
          for (const f of visible) {
            const scope = f.scope === 'private' ? ' 🔒' : ''
            lines.push(`• [${f.addedByName}] ${f.content} (${relativeTime(f.timestamp)})${scope}`)
          }
          text = lines.join('\n')
        }
        break
      }

      // ── /forget ────────────────────────────────────────────────────────────
      case '/forget': {
        if (!args) {
          text = 'Usage: /forget <text>\nExample: /forget meeting with Bilal'
          break
        }
        // Only delete facts the user themselves added
        const matches = this.memory
          .queryMemory(teamId, args, userId)
          .filter((f) => f.addedBy === userId)

        if (matches.length === 0) {
          text = `🔍 No memories matching "${args}" found that belong to you.`
        } else {
          let deleted = 0
          for (const f of matches) {
            if (this.memory.deleteFact(teamId, f.id, userId)) deleted++
          }
          text = `🗑️ Removed ${deleted} memor${deleted === 1 ? 'y' : 'ies'} matching "${args}".`
        }
        break
      }

      // ── /private ───────────────────────────────────────────────────────────
      case '/private': {
        if (!args) {
          text = 'Usage: /private <your message>\nThis chat will not be stored in team memory.'
          break
        }
        // Process through LLM using shared memory context for reading,
        // but skip fact extraction so nothing gets written to shared memory.
        const memoryContext = this.memory.getContextForPrompt(teamId, userId, args)
        const systemPrompt  = this.buildSystemPrompt(userName, lang, memoryContext, false)
        const sessionKey    = `${teamId}:${userId}:private`

        if (!this.histories.has(sessionKey)) this.histories.set(sessionKey, [])
        const history = this.histories.get(sessionKey)!

        const response = await this.llm.chat(systemPrompt, args, { history })

        history.push({ role: 'user',      content: args })
        history.push({ role: 'assistant', content: response })
        if (history.length > MAX_HISTORY_TURNS * 2) history.splice(0, 2)

        text = `🔒 ${response}`
        break
      }

      default:
        return null  // Not a known command — let normal processing handle it
    }

    return { text, language: lang }
  }

  // ─── Skill loader ──────────────────────────────────────────────────────────

  private loadSkills(): void {
    // Push a reminder message through every active channel for a given user
    const sendFn = async (teamId: string, userId: string, text: string): Promise<void> => {
      const msg: OutgoingMessage = { text, language: 'en' }
      await Promise.allSettled(this.channels.map((ch) => ch.send(teamId, userId, msg)))
    }

    // Add a fact to shared team memory (used by NotesSkill to surface notes in /memory)
    const addFact = (teamId: string, userId: string, userName: string, content: string): void => {
      this.memory.addFact(teamId, userId, userName, content, 'shared')
    }

    this.skills = [
      new RemindersSkill(sendFn, this.config.dataDir),
      new NotesSkill(addFact, this.config.dataDir),
      new WebSearchSkill(),
    ]
    console.log(`[Skills] Loaded: ${this.skills.map((s) => s.name).join(', ')}`)
  }

  // ─── System prompt builder ─────────────────────────────────────────────────

  private buildSystemPrompt(
    userName: string,
    language: string,
    memoryContext: string,
    isVoice: boolean,
  ): string {
    const wordLimit = isVoice ? 'under 80 words' : 'under 200 words'

    return [
      `You are ClewMind, a helpful AI assistant for a team or family.`,
      `You communicate naturally in whatever language the user speaks.`,
      `You remember what team members tell you and share relevant context.`,
      memoryContext ? `\n${memoryContext}` : '',
      `\nCURRENT USER: ${userName}`,
      `LANGUAGE: Respond in ${language}. If the user spoke Urdu, respond in Urdu. ` +
        `If they spoke Arabic, respond in Arabic. Match their language exactly.`,
      `\nRules:`,
      `- Keep responses concise (${wordLimit})`,
      `- If you learn something new, briefly acknowledge it`,
      `- Reference team members by name when relevant`,
      `- Be warm and natural, like a helpful family member`,
      `- If asked about something another team member mentioned, share it`,
    ]
      .filter(Boolean)
      .join('\n')
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function relativeTime(isoTimestamp: string): string {
  const diffSec = Math.floor((Date.now() - new Date(isoTimestamp).getTime()) / 1000)
  if (diffSec < 60)     return 'just now'
  if (diffSec < 3600)   return `${Math.floor(diffSec / 60)}m ago`
  if (diffSec < 7200)   return '1h ago'
  if (diffSec < 86400)  return `${Math.floor(diffSec / 3600)}h ago`
  if (diffSec < 172800) return 'yesterday'
  return new Date(isoTimestamp).toLocaleDateString()
}
