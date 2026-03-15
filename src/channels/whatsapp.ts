/**
 * WhatsApp channel adapter — @whiskeysockets/baileys
 *
 * DISCLAIMER: Baileys connects to WhatsApp Web via reverse-engineered protocol.
 * This is for personal / demo use only. Violating WhatsApp ToS can get your
 * number banned. Do NOT use for bulk messaging or automation at scale.
 *
 * First run: a QR code is printed in the terminal. Scan it with WhatsApp
 * (Linked Devices → Link a Device). Credentials are saved to
 * data/whatsapp-auth/ so subsequent runs connect automatically.
 */

import { mkdirSync } from 'fs'
import type { ChannelAdapter, IncomingMessage, OutgoingMessage } from '../types.js'

// Baileys and pino types kept as `any` — loaded via dynamic import to avoid
// ESM/CJS interop issues under NodeNext module resolution.
type WASocket  = any
type WAMessage = any

type OnMessageCallback = (message: IncomingMessage) => Promise<OutgoingMessage>
type PassiveCallback   = (teamId: string, userId: string, userName: string, content: string) => void

// ─── WhatsApp Adapter ─────────────────────────────────────────────────────────

export class WhatsAppAdapter implements ChannelAdapter {
  readonly name = 'whatsapp' as const

  private authDir: string
  private defaultLanguage: string
  private onMessage: OnMessageCallback
  private onPassive: PassiveCallback

  private sock: WASocket = null
  private shouldReconnect = true

  // Cache last-seen chat JID per userId (used by push send() for reminders)
  private activeChatJids: Map<string, string> = new Map()

  // Allowlist of phone numbers (digits only) that may trigger the bot.
  // Empty = accept all senders.
  private allowedNumbers: Set<string> = new Set()

  constructor(
    authDir: string,
    defaultLanguage: string,
    onMessage: OnMessageCallback,
    onPassive: PassiveCallback,
  ) {
    this.authDir         = authDir
    this.defaultLanguage = defaultLanguage
    this.onMessage       = onMessage
    this.onPassive       = onPassive
    mkdirSync(authDir, { recursive: true })

    // Parse WHATSAPP_ALLOWED_NUMBERS — comma-separated E.164 or bare numbers.
    // Normalize to digits-only so they match Baileys JID format (no + prefix).
    const raw = process.env['WHATSAPP_ALLOWED_NUMBERS'] ?? ''
    if (raw.trim()) {
      for (const entry of raw.split(',')) {
        const digits = entry.replace(/\D/g, '')
        if (digits) this.allowedNumbers.add(digits)
      }
      console.log(`[WhatsApp] Allowlist: ${this.allowedNumbers.size} number(s) configured`)
    }
  }

  // ─── Lifecycle ──────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    console.log('[WhatsApp] Starting — scan the QR code if this is your first run…')
    await this.connect()
  }

  async stop(): Promise<void> {
    this.shouldReconnect = false
    try { this.sock?.end?.(new Error('manual stop')) } catch { /* already closed */ }
    console.log('[WhatsApp] Adapter stopped.')
  }

  // ─── Push send (for reminders / external callers) ───────────────────────────

  async send(_teamId: string, userId: string, message: OutgoingMessage): Promise<void> {
    if (!this.sock) return
    const jid = this.activeChatJids.get(userId) ?? _teamId
    try {
      await this.sendToJid(jid, message)
    } catch (err) {
      console.error(`[WhatsApp] send() failed for ${jid}:`, (err as Error).message)
    }
  }

  // ─── Connection / reconnect loop ────────────────────────────────────────────

  private async connect(): Promise<void> {
    // Dynamic import — Baileys 6.x exposes all symbols as top-level named
    // exports on the module namespace. raw.default is makeWASocket itself
    // (the ESM default), NOT a namespace wrapper, so we use raw directly.
    const raw = await import('@whiskeysockets/baileys') as any

    const makeWASocket             = raw.makeWASocket             as any
    const useMultiFileAuthState    = raw.useMultiFileAuthState    as any
    const DisconnectReason         = raw.DisconnectReason         as any
    const downloadMediaMessage     = raw.downloadMediaMessage     as any
    const fetchLatestBaileysVersion = raw.fetchLatestBaileysVersion as any
    const isJidGroup: (j: string) => boolean     = raw.isJidGroup
    const isJidBroadcast: (j: string) => boolean = raw.isJidBroadcast
    // Browsers helper supplies browser fingerprints WhatsApp accepts
    const Browsers                 = raw.Browsers                 as any

    // Silent pino logger so Baileys doesn't flood the console
    const pinoMod  = await import('pino')
    const pino     = (pinoMod as any).default ?? pinoMod
    const logger   = pino({ level: 'silent' })

    // Fetch the WA Web version WhatsApp currently accepts — avoids 405 rejections
    const { version } = await fetchLatestBaileysVersion()
    console.log(`[WhatsApp] WA version: ${version.join('.')}`)

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir)

    this.sock = makeWASocket({
      version,
      auth:                state,
      logger,
      printQRInTerminal:   false,          // we handle QR display ourselves
      browser:             Browsers?.macOS('Desktop') ?? ['Mac OS X', 'Desktop', '126.0.0.0'],
      syncFullHistory:     false,
      markOnlineOnConnect: false,
      connectTimeoutMs:    60_000,         // give QR scan flow enough time
    })

    // Persist credentials whenever they change
    this.sock.ev.on('creds.update', saveCreds)

    // ── Contacts sync — map phone JIDs to LID for allowlist ──────────────────
    // WhatsApp Multi-Device sends @lid identifiers in messages instead of phone
    // numbers. When contacts sync, each contact has both its phone-based id and
    // a lid field. We use this to keep allowedNumbers current.
    this.sock.ev.on('contacts.upsert', (contacts: any[]) => {
      for (const contact of contacts) {
        const phoneNum = (contact.id?.split('@')[0] ?? '').split(':')[0] ?? ''
        if (this.allowedNumbers.has(phoneNum) && contact.lid) {
          const lidNum = (contact.lid.split('@')[0] ?? '').split(':')[0] ?? ''
          if (lidNum && !this.allowedNumbers.has(lidNum)) {
            this.allowedNumbers.add(lidNum)
            console.log(`[WhatsApp] Allowlist: mapped ${phoneNum} → LID ${lidNum}`)
          }
        }
      }
    })

    // ── Connection lifecycle events ───────────────────────────────────────────
    this.sock.ev.on('connection.update', async (update: any) => {
      const { connection, lastDisconnect, qr } = update

      if (qr) {
        // qrcode-terminal is CJS; .default may or may not be set depending on Node version
        const qrMod  = await import('qrcode-terminal')
        const qrTerm = (qrMod as any).default ?? qrMod
        console.log('\n[WhatsApp] ──────────────────────────────────────────')
        console.log('[WhatsApp] Scan this QR with your phone:')
        console.log('[WhatsApp] WhatsApp → ⋮ Menu → Linked Devices → Link a Device')
        console.log('[WhatsApp] ──────────────────────────────────────────\n')
        qrTerm.generate(qr, { small: true })
        console.log('\n[WhatsApp] QR code expires in ~60 seconds.\n')
      }

      if (connection === 'open') {
        const phoneNumber = (this.sock?.user?.id ?? '').split(':')[0]
        console.log(`[WhatsApp] Connected as +${phoneNumber}`)
        // Resolve configured phone numbers to their JIDs (WhatsApp now uses @lid privacy IDs)
        void this.resolveAllowedNumbers()
      }

      if (connection === 'close') {
        const err        = lastDisconnect?.error as any
        const statusCode = err?.output?.statusCode
        const errMsg     = err?.message ?? err?.toString() ?? 'unknown'
        const loggedOut  = statusCode === DisconnectReason?.loggedOut

        console.warn(`[WhatsApp] Connection closed — code: ${statusCode}, reason: ${errMsg}`)

        if (loggedOut) {
          console.warn('[WhatsApp] Logged out — delete data/whatsapp-auth/ and restart to re-scan QR')
          this.shouldReconnect = false
          return
        }

        if (statusCode === 405) {
          console.warn(
            '[WhatsApp] Code 405: WhatsApp rejected the connection.\n' +
            '  • If stuck in a 405 loop, delete data/whatsapp-auth/ and restart\n' +
            '  • Make sure no other WhatsApp Web sessions are active on this number',
          )
        }

        if (this.shouldReconnect) {
          const delay = statusCode === 408 ? 8000 : 5000
          console.log(`[WhatsApp] Reconnecting in ${delay / 1000}s…`)
          setTimeout(() => this.connect(), delay)
        }
      }
    })

    // ── Incoming messages ─────────────────────────────────────────────────────
    this.sock.ev.on('messages.upsert', async ({ messages, type }: any) => {
      if (type !== 'notify') return
      for (const msg of messages) {
        this.handleMessage(msg, { isJidGroup, isJidBroadcast, downloadMediaMessage })
          .catch((err) =>
            console.error('[WhatsApp] handleMessage error:', (err as Error).message),
          )
      }
    })
  }

  // ─── Message handler ─────────────────────────────────────────────────────────

  private async handleMessage(
    msg: WAMessage,
    fns: {
      isJidGroup: (j: string) => boolean
      isJidBroadcast: (j: string) => boolean
      downloadMediaMessage: any
    },
  ): Promise<void> {
    const { isJidGroup, isJidBroadcast, downloadMediaMessage } = fns

    // Skip own messages, system messages, broadcast/status
    if (msg.key?.fromMe)                           return
    if (!msg.key?.remoteJid)                       return
    if (isJidBroadcast(msg.key.remoteJid))         return
    if (msg.key.remoteJid === 'status@broadcast')  return

    const chatJid  = msg.key.remoteJid as string
    const isGroup  = isJidGroup(chatJid)

    // In groups the actual sender is key.participant; in DMs it's the chatJid
    const senderJid = isGroup ? (msg.key.participant ?? chatJid) : chatJid
    const userId    = senderJid as string
    const teamId    = isGroup ? chatJid : `dm-${senderJid}`
    const userName  = (msg.pushName as string | undefined) ?? senderJid.split('@')[0] ?? 'Unknown'

    // Allowlist check — strip device suffix to get bare number/LID, then check set
    if (this.allowedNumbers.size > 0) {
      const senderNum = (senderJid.split('@')[0] ?? '').split(':')[0] ?? ''
      if (!this.allowedNumbers.has(senderNum)) return
    }

    // Cache JID for push-send
    this.activeChatJids.set(userId, chatJid)

    // ── Extract text ─────────────────────────────────────────────────────────
    const m = msg.message ?? {}
    const textRaw = (
      (m.conversation              as string | undefined) ||
      (m.extendedTextMessage?.text as string | undefined) ||
      (m.imageMessage?.caption     as string | undefined) ||
      (m.videoMessage?.caption     as string | undefined) ||
      ''
    ).trim()

    // ── Detect voice note (ptt = push-to-talk) ───────────────────────────────
    const isVoice = !!(m.audioMessage?.ptt)
    let voiceFile: Buffer | undefined
    let text = textRaw

    if (isVoice) {
      voiceFile = await this.downloadWithRetry(msg, downloadMediaMessage)
      if (voiceFile) {
        console.log(`[WhatsApp] Voice note from ${userName} (${voiceFile.length} bytes)`)
      }
      if (!text) text = '[voice message]'
    }

    // Skip if no content at all
    if (!text && !isVoice) return

    // ── Passive extraction — every visible group message ─────────────────────
    if (isGroup && text.length >= 10 && !text.startsWith('/') && !text.startsWith('!')) {
      this.onPassive(teamId, userId, userName, text)
    }

    // ── Decide whether the bot should actively reply ──────────────────────────
    const botNum    = (this.sock?.user?.id ?? '').split(':')[0]  // e.g. "447700900123"
    const mentioned = this.isMentioned(msg, botNum)
    const isReply   = this.isReplyToBot(msg, botNum)

    // Respond in DMs always; in groups only when mentioned, replied to, or voice
    const shouldReply = !isGroup || isVoice || mentioned || isReply
    if (!shouldReply) return

    // Strip @mentions from text before passing to engine
    const cleanText = text.replace(/@\d+/g, '').trim() || '[voice message]'

    const incoming: IncomingMessage = {
      channelType: 'whatsapp',
      teamId,
      userId,
      userName,
      content: cleanText,
      isVoice,
      voiceFile,
      language: this.defaultLanguage,
      rawEvent: msg,
    }

    console.log(
      `[WhatsApp] ${isGroup ? `Group ${chatJid.slice(0, 15)}…` : 'DM'} | ` +
      `${userName}: ${cleanText.slice(0, 80)}`,
    )

    try {
      // Show presence indicator while processing
      await this.sock.sendPresenceUpdate(isVoice ? 'recording' : 'composing', chatJid)

      const reply = await this.onMessage(incoming)
      await this.sendToJid(chatJid, reply)

      await this.sock.sendPresenceUpdate('paused', chatJid)
    } catch (err) {
      console.error('[WhatsApp] Failed to send reply:', (err as Error).message)
      // Don't attempt error-reply to avoid loops
    }
  }

  // ─── Allowlist LID resolution ────────────────────────────────────────────────
  //
  // WhatsApp Multi-Device uses privacy-preserving @lid identifiers instead of
  // real phone numbers in message JIDs. This method calls onWhatsApp() for each
  // configured number to discover its actual JID (which may be a @lid), then
  // adds that JID's numeric part to allowedNumbers so the check still works.

  private async resolveAllowedNumbers(): Promise<void> {
    if (this.allowedNumbers.size === 0 || !this.sock) return
    console.log(`[WhatsApp] Resolving allowlist (${this.allowedNumbers.size} number(s))…`)

    for (const num of [...this.allowedNumbers]) {
      try {
        const results = await this.sock.onWhatsApp(num) as Array<{ exists: boolean; jid: string; lid?: string }>
        if (results?.[0]?.exists) {
          // Add the LID (privacy identifier used in actual message JIDs)
          const lid    = results[0].lid
          if (lid) {
            const lidNum = (lid.split('@')[0] ?? '').split(':')[0] ?? ''
            if (lidNum && !this.allowedNumbers.has(lidNum)) {
              this.allowedNumbers.add(lidNum)
              console.log(`[WhatsApp] Allowlist: added LID ${lidNum} for ${num}`)
            }
          }
        } else {
          console.warn(`[WhatsApp] Allowlist: ${num} not found on WhatsApp`)
        }
      } catch (err) {
        console.warn(`[WhatsApp] Could not resolve allowlist number ${num}:`, (err as Error).message)
      }
    }
  }

  // ─── Media download with one retry ───────────────────────────────────────────

  private async downloadWithRetry(
    msg: WAMessage,
    downloadMediaMessage: any,
  ): Promise<Buffer | undefined> {
    try {
      return await downloadMediaMessage(msg, 'buffer', {}) as Buffer
    } catch (err) {
      console.warn('[WhatsApp] Media download failed, retrying in 1s…', (err as Error).message)
      await new Promise((r) => setTimeout(r, 1000))
      try {
        return await downloadMediaMessage(msg, 'buffer', {}) as Buffer
      } catch (err2) {
        console.error('[WhatsApp] Media download retry failed:', (err2 as Error).message)
        return undefined
      }
    }
  }

  // ─── Send helper ─────────────────────────────────────────────────────────────

  private async sendToJid(jid: string, reply: OutgoingMessage): Promise<void> {
    if (!this.sock) return

    if (reply.voiceFile && reply.voiceFile.length > 0) {
      // ptt: true makes WhatsApp render it as a voice note, not an audio file
      await this.sock.sendMessage(jid, {
        audio:    reply.voiceFile,
        mimetype: 'audio/ogg; codecs=opus',
        ptt:      true,
      })
      // Send text transcript in italics as a follow-up
      if (reply.text.trim()) {
        await this.sock.sendMessage(jid, { text: `_${reply.text.trim()}_` })
      }
    } else {
      await this.sock.sendMessage(jid, { text: reply.text })
    }
  }

  // ─── Mention / reply detection ────────────────────────────────────────────────

  /** Returns true if the bot's phone number appears in @mentions. */
  private isMentioned(msg: WAMessage, botNum: string): boolean {
    if (!botNum) return false
    const mentions: string[] = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid ?? []
    if (mentions.some((jid: string) => jid.startsWith(botNum))) return true
    // Also match plain @number in text
    return this.extractRawText(msg).includes(botNum)
  }

  /** Returns true if the message quotes/replies to a message sent by the bot. */
  private isReplyToBot(msg: WAMessage, botNum: string): boolean {
    if (!botNum) return false
    const ctx = msg.message?.extendedTextMessage?.contextInfo
    if (!ctx?.stanzaId) return false
    // participant is the JID of the original message author
    const quotedParticipant: string = ctx.participant ?? ''
    return quotedParticipant.startsWith(botNum)
  }

  private extractRawText(msg: WAMessage): string {
    const m = msg.message ?? {}
    return (
      (m.conversation              as string | undefined) ||
      (m.extendedTextMessage?.text as string | undefined) ||
      ''
    )
  }
}
