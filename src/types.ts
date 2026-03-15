// ─── Core shared TypeScript interfaces for clewmind ───────────────────────────

export interface IncomingMessage {
  channelType: 'discord' | 'whatsapp' | 'web'
  teamId: string           // group/server ID
  userId: string           // individual user ID
  userName: string
  content: string          // text content (or transcribed voice)
  isVoice: boolean
  voiceFile?: Buffer       // raw audio if voice message
  language?: string        // detected language
  rawEvent?: any           // original platform event
}

export interface OutgoingMessage {
  text: string
  voiceFile?: Buffer       // generated voice response
  language: string
}

export interface TeamMemory {
  teamId: string
  members: Record<string, { name: string; joinedAt: string }>
  facts: MemoryFact[]
}

export interface MemoryFact {
  id: string
  content: string
  addedBy: string
  addedByName: string
  timestamp: string
  scope: 'shared' | 'private'
  tags: string[]
  expiresAt?: string
}

export interface Skill {
  name: string
  description: string
  canHandle(message: string, context: SkillContext): boolean
  execute(message: string, context: SkillContext): Promise<string>
}

// ─── Extended types used across modules ───────────────────────────────────────

export interface SkillContext {
  teamId: string
  userId: string
  userName: string
  language: string
  memory: TeamMemory
}

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface LLMResponse {
  text: string
  model: string
  usage?: {
    promptTokens: number
    completionTokens: number
  }
}

export interface VoiceTranscription {
  text: string
  language: string
  confidence?: number
}

export interface ChannelAdapter {
  name: 'discord' | 'whatsapp' | 'web'
  start(): Promise<void>
  stop(): Promise<void>
  send(teamId: string, userId: string, message: OutgoingMessage): Promise<void>
}

export interface Reminder {
  id: string
  teamId: string
  userId: string
  userName: string
  message: string
  cronExpression: string
  createdAt: string
  active: boolean
}

export interface Note {
  id: string
  teamId: string
  userId: string
  userName: string
  title: string
  content: string
  createdAt: string
  updatedAt: string
  tags: string[]
}

export interface AppConfig {
  groqApiKey: string
  openrouterApiKey?: string
  discordBotToken?: string
  defaultLanguage: string
  voiceEnabled: boolean
  dataDir: string
  webPort: number
}
