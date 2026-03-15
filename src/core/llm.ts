import Groq from 'groq-sdk'
import type { AppConfig } from '../types.js'

// ─── LLM Provider ─────────────────────────────────────────────────────────────
// Primary  : Groq  (llama-3.3-70b-versatile — fast, free tier)
// Fallback : OpenRouter (plain fetch — no extra SDK dependency)

const GROQ_TIMEOUT_MS    = 30_000
const OPENROUTER_BASE    = 'https://openrouter.ai/api/v1/chat/completions'
const MODEL_SMART        = 'llama-3.3-70b-versatile'
const MODEL_FAST         = 'llama-3.1-8b-instant'
const FALLBACK_TEXT      = "I'm having trouble thinking right now. Please try again."

export interface ChatOptions {
  model?: string
  maxTokens?: number
  /** Prior user/assistant turns for multi-turn conversations (no system message). */
  history?: Array<{ role: 'user' | 'assistant'; content: string }>
}

export class LLM {
  private config: AppConfig
  private groq: Groq

  constructor(config: AppConfig) {
    this.config = config
    this.groq = new Groq({ apiKey: config.groqApiKey, timeout: GROQ_TIMEOUT_MS })
  }

  // ─── Public API ─────────────────────────────────────────────────────────────

  /**
   * Send a chat request. Returns the assistant's text reply.
   * Tries Groq first; if it fails and OpenRouter is configured, tries that next.
   * Falls back to a safe error string if both fail.
   */
  async chat(
    systemPrompt: string,
    userMessage: string,
    options: ChatOptions = {},
  ): Promise<string> {
    const model      = options.model     ?? MODEL_SMART
    const maxTokens  = options.maxTokens ?? 1024
    const messages   = buildMessages(systemPrompt, userMessage, options.history)

    if (this.config.groqApiKey) {
      try {
        return await this.callGroq(messages, model, maxTokens)
      } catch (err) {
        console.warn('[LLM] Groq failed, trying fallback:', (err as Error).message)
      }
    }

    if (this.config.openrouterApiKey) {
      try {
        return await this.callOpenRouter(messages, model, maxTokens)
      } catch (err) {
        console.warn('[LLM] OpenRouter also failed:', (err as Error).message)
      }
    }

    return FALLBACK_TEXT
  }

  /**
   * Fast extraction call — uses the cheapest/quickest Groq model.
   * Designed for memory extraction that runs on every message.
   * Returns the raw text response (caller interprets "NO_FACT" etc.).
   */
  async quickExtract(prompt: string): Promise<string> {
    if (!this.config.groqApiKey) return FALLBACK_TEXT

    const messages: GroqMessage[] = [{ role: 'user', content: prompt }]
    try {
      return await this.callGroq(messages, MODEL_FAST, 128)
    } catch (err) {
      console.warn('[LLM] quickExtract failed:', (err as Error).message)
      return FALLBACK_TEXT
    }
  }

  /** Build the system prompt for the main assistant persona. */
  buildSystemPrompt(language: string, memoryContext?: string): string {
    const parts = [
      `You are clewmind, a helpful AI team assistant. Be concise and friendly. Respond in the same language as the user (detected: ${language}).`,
    ]
    if (memoryContext) parts.push(memoryContext)
    return parts.join('\n\n')
  }

  // ─── Private: Groq ──────────────────────────────────────────────────────────

  private async callGroq(
    messages: GroqMessage[],
    model: string,
    maxTokens: number,
  ): Promise<string> {
    const completion = await this.groq.chat.completions.create({
      model,
      messages,
      max_tokens: maxTokens,
    })
    return completion.choices[0]?.message?.content?.trim() ?? ''
  }

  // ─── Private: OpenRouter (plain fetch) ──────────────────────────────────────

  private async callOpenRouter(
    messages: GroqMessage[],
    model: string,
    maxTokens: number,
  ): Promise<string> {
    const res = await fetch(OPENROUTER_BASE, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.openrouterApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: `meta-llama/${model}`,   // remap Groq model names to OpenRouter format
        messages,
        max_tokens: maxTokens,
      }),
      signal: AbortSignal.timeout(GROQ_TIMEOUT_MS),
    })

    if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${await res.text()}`)

    const data = (await res.json()) as { choices: Array<{ message: { content: string } }> }
    return data.choices[0]?.message?.content?.trim() ?? ''
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

type GroqMessage = { role: 'system' | 'user' | 'assistant'; content: string }

function buildMessages(
  systemPrompt: string,
  userMessage: string,
  history: ChatOptions['history'] = [],
): GroqMessage[] {
  return [
    { role: 'system', content: systemPrompt },
    ...(history ?? []),
    { role: 'user', content: userMessage },
  ]
}
