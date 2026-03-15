import { createServer, type Server } from 'http'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import express from 'express'
import { join } from 'path'
import type { ChannelAdapter, IncomingMessage, OutgoingMessage } from '../types.js'

const WEB_DIR = join(process.cwd(), 'web')

type OnMessageCallback = (msg: IncomingMessage) => Promise<OutgoingMessage>

interface ClientState {
  userId: string
  userName: string
  teamId: string
}

export class WebAdapter implements ChannelAdapter {
  readonly name = 'web' as const
  private port: number
  private onMessage: OnMessageCallback
  private server?: Server
  private wss?: WebSocketServer
  // socket → state  (for message handler)
  private socketState = new Map<WebSocket, ClientState>()
  // userId → socket  (for push sends)
  private userSocket = new Map<string, WebSocket>()

  constructor(port: number, onMessage: OnMessageCallback) {
    this.port = port
    this.onMessage = onMessage
  }

  async start(): Promise<void> {
    const app = express()
    app.use(express.static(WEB_DIR))
    app.use(express.json())

    app.get('/', (_req, res) => res.sendFile(join(WEB_DIR, 'index.html')))

    // ── GET /api/memory ────────────────────────────────────────────────────────
    // Proxies /memory command to get team facts for the sidebar
    app.get('/api/memory', async (req, res) => {
      const userId   = String(req.query.userId   ?? 'anon')
      const teamId   = String(req.query.teamId   ?? 'web-default')
      const userName = String(req.query.userName ?? 'Web User')
      try {
        const reply = await this.onMessage({
          channelType: 'web', teamId, userId, userName,
          content: '/memory', isVoice: false,
        })
        res.json({ text: reply.text, language: reply.language })
      } catch {
        res.json({ text: '🧠 No memories yet.', language: 'en' })
      }
    })

    // ── POST /api/voice (raw audio body) ───────────────────────────────────────
    app.post(
      '/api/voice',
      express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '10mb' }),
      async (req, res) => {
        const userId   = String(req.query.userId   ?? 'anon')
        const teamId   = String(req.query.teamId   ?? 'web-default')
        const userName = String(req.query.userName ?? 'Web User')

        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          res.status(400).json({ error: 'No audio data' })
          return
        }
        try {
          const incoming: IncomingMessage = {
            channelType: 'web', teamId, userId, userName,
            content: '', isVoice: true, voiceFile: req.body,
          }
          const reply = await this.onMessage(incoming)
          res.json({
            text:          reply.text,
            language:      reply.language,
            transcription: incoming.content,  // mutated by engine STT
            voiceBase64:   reply.voiceFile?.toString('base64'),
          })
        } catch {
          res.status(500).json({ error: 'Processing failed' })
        }
      },
    )

    this.server = createServer(app)
    this.wss    = new WebSocketServer({ server: this.server, path: '/ws' })

    this.wss.on('connection', (ws) => {
      const state: ClientState = {
        userId:   `anon-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        userName: 'Web User',
        teamId:   'web-default',
      }
      this.socketState.set(ws, state)

      ws.on('message', async (raw: RawData, isBinary: boolean) => {
        try {
          // ── Binary frame → voice message ───────────────────────────────────
          if (isBinary) {
            const audioBuffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer)
            const incoming: IncomingMessage = {
              channelType: 'web',
              teamId:   state.teamId,
              userId:   state.userId,
              userName: state.userName,
              content:  '',
              isVoice:  true,
              voiceFile: audioBuffer,
            }
            const reply = await this.onMessage(incoming)
            this.sendTo(ws, {
              type:          'message',
              text:          reply.text,
              language:      reply.language,
              transcription: incoming.content,   // mutated by STT pipeline
              voiceBase64:   reply.voiceFile?.toString('base64'),
              isVoice:       true,
            })
            return
          }

          // ── JSON text frame ────────────────────────────────────────────────
          const payload = JSON.parse(raw.toString())
          const { type = 'message', userId, userName, teamId, content, isVoice } = payload

          // Update identity when the client sends it
          if (userId) {
            // Remove old userId→socket binding before updating
            if (userId !== state.userId) {
              this.userSocket.delete(state.userId)
              state.userId = userId
            }
            state.userName = userName ?? state.userName
            state.teamId   = teamId   ?? state.teamId
            this.userSocket.set(state.userId, ws)
          }

          // 'register' is identity-only — no reply needed
          if (type === 'register') return

          const reply = await this.onMessage({
            channelType: 'web',
            teamId:   state.teamId,
            userId:   state.userId,
            userName: state.userName,
            content:  content ?? '',
            isVoice:  isVoice ?? false,
          })
          this.sendTo(ws, {
            type:        'message',
            text:        reply.text,
            language:    reply.language,
            voiceBase64: reply.voiceFile?.toString('base64'),
          })
        } catch (err) {
          console.error('[Web] message error:', err)
          this.sendTo(ws, { type: 'error', text: 'Error processing message.', language: 'en' })
        }
      })

      ws.on('close', () => {
        this.userSocket.delete(state.userId)
        this.socketState.delete(ws)
      })
    })

    await new Promise<void>((resolve) => {
      this.server!.listen(this.port, () => {
        console.log(`[Web] Chat UI → http://localhost:${this.port}`)
        resolve()
      })
    })
  }

  async stop(): Promise<void> {
    this.wss?.close()
    await new Promise<void>((resolve) => this.server?.close(() => resolve()))
  }

  async send(_teamId: string, userId: string, message: OutgoingMessage): Promise<void> {
    const ws = this.userSocket.get(userId)
    if (ws?.readyState === WebSocket.OPEN) {
      this.sendTo(ws, {
        type:        'message',
        text:        message.text,
        language:    message.language,
        voiceBase64: message.voiceFile?.toString('base64'),
      })
    }
  }

  private sendTo(ws: WebSocket, payload: object): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload))
    }
  }
}
