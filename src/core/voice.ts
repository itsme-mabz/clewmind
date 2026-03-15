import Groq from 'groq-sdk'
import { execFile, execFileSync } from 'child_process'
import { promisify } from 'util'
import { writeFile, readFile, unlink } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomUUID } from 'crypto'
import type { VoiceTranscription } from '../types.js'

const execFileAsync = promisify(execFile)

// ─── Voice Module ──────────────────────────────────────────────────────────────
// STT : Groq Whisper (whisper-large-v3-turbo)
// TTS : edge-tts CLI (free Microsoft Neural TTS)
// Conversion : ffmpeg (optional; used to normalise exotic audio formats)

const VOICE_MAP: Record<string, string> = {
  ur: 'ur-PK-UzmaNeural',
  hi: 'hi-IN-SwaraNeural',
  ar: 'ar-SA-ZariyahNeural',
  en: 'en-US-JennyNeural',
  es: 'es-MX-DaliaNeural',
  fr: 'fr-FR-DeniseNeural',
  tr: 'tr-TR-EmelNeural',
  bn: 'bn-BD-NabanitaNeural',
  zh: 'zh-CN-XiaoxiaoNeural',
  pt: 'pt-BR-FranciscaNeural',
  de: 'de-DE-KatjaNeural',
  id: 'id-ID-GadisNeural',
}

// Formats Groq Whisper accepts natively — no conversion needed
const GROQ_NATIVE_FORMATS = new Set(['mp3', 'mp4', 'mpeg', 'mpga', 'm4a', 'wav', 'webm', 'ogg', 'flac', 'opus'])

// Max words before TTS truncation (keeps responses under ~90s of audio)
const MAX_TTS_WORDS = 200

// Groq API timeout (ms)
const GROQ_TIMEOUT_MS = 30_000

export class Voice {
  private groq: Groq
  private defaultLanguage: string

  constructor(groqApiKey: string, defaultLanguage = 'en') {
    this.groq = new Groq({ apiKey: groqApiKey, timeout: GROQ_TIMEOUT_MS })
    this.defaultLanguage = defaultLanguage
  }

  // ─── STT ──────────────────────────────────────────────────────────────────────

  /**
   * Transcribe raw audio to text via Groq Whisper.
   * @param audioBuffer - Raw audio bytes (OGG from Discord/WhatsApp, WEBM from browser, etc.)
   * @param format      - File extension hint: 'ogg', 'webm', 'mp3', etc.
   */
  async transcribeVoice(audioBuffer: Buffer, format: string): Promise<VoiceTranscription> {
    const ext = format.toLowerCase().replace('.', '')
    let inputBuffer = audioBuffer
    let inputExt = ext

    // Try ffmpeg conversion only if format isn't natively supported
    if (!GROQ_NATIVE_FORMATS.has(ext)) {
      const converted = await this.convertWithFfmpeg(audioBuffer, ext, 'mp3')
      if (converted) {
        inputBuffer = converted
        inputExt = 'mp3'
        console.log(`[Voice] Converted ${ext} → mp3 via ffmpeg`)
      } else {
        // No ffmpeg — send as-is and let Groq attempt it
        console.warn(`[Voice] ffmpeg unavailable for ${ext}, sending raw to Whisper`)
      }
    }

    // Build a File object Groq SDK accepts
    const filename = `audio.${inputExt}`
    const file = new File([inputBuffer], filename, { type: this.mimeType(inputExt) })

    const transcription = await this.groq.audio.transcriptions.create({
      file,
      model: 'whisper-large-v3-turbo',
      response_format: 'verbose_json',
    })

    // verbose_json includes language detection
    const detectedLang = (transcription as any).language ?? this.defaultLanguage
    const text = transcription.text.trim()

    console.log(`[Voice] Transcribed ${inputBuffer.length} bytes | lang: ${detectedLang} | ${text.length} chars`)

    return { text, language: detectedLang }
  }

  // ─── TTS ──────────────────────────────────────────────────────────────────────

  /**
   * Synthesize text to MP3 speech via edge-tts CLI.
   * Returns null-sized Buffer and logs a warning if edge-tts is not installed.
   */
  async synthesizeSpeech(text: string, language: string): Promise<Buffer> {
    if (!isVoiceSupported()) {
      console.warn('[Voice] edge-tts not found or VOICE_ENABLED=false — skipping TTS')
      return Buffer.alloc(0)
    }

    const truncated = truncateToWords(text, MAX_TTS_WORDS)
    if (truncated.length < text.length) {
      console.log(`[Voice] TTS text truncated to ${MAX_TTS_WORDS} words`)
    }

    const voice = pickVoice(language)
    const outPath = join(tmpdir(), `clewmind-tts-${randomUUID()}.mp3`)

    try {
      await execFileAsync('edge-tts', [
        '--voice', voice,
        '--text', truncated,
        '--write-media', outPath,
      ])

      const audio = await readFile(outPath)
      console.log(`[Voice] Synthesized ${audio.length} bytes | voice: ${voice}`)
      return audio
    } catch (err) {
      console.error('[Voice] edge-tts failed:', err)
      return Buffer.alloc(0)
    } finally {
      await unlink(outPath).catch(() => {/* already gone */})
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────────

  /**
   * Attempt to convert audio with ffmpeg. Returns null if ffmpeg is unavailable.
   */
  private async convertWithFfmpeg(
    input: Buffer,
    fromExt: string,
    toExt: string,
  ): Promise<Buffer | null> {
    if (!isFfmpegAvailable()) return null

    const id = randomUUID()
    const inPath = join(tmpdir(), `clewmind-in-${id}.${fromExt}`)
    const outPath = join(tmpdir(), `clewmind-out-${id}.${toExt}`)

    try {
      await writeFile(inPath, input)
      await execFileAsync('ffmpeg', ['-y', '-i', inPath, '-ar', '16000', '-ac', '1', outPath])
      return await readFile(outPath)
    } catch (err) {
      console.warn('[Voice] ffmpeg conversion failed:', (err as Error).message)
      return null
    } finally {
      await Promise.all([
        unlink(inPath).catch(() => {}),
        unlink(outPath).catch(() => {}),
      ])
    }
  }

  private mimeType(ext: string): string {
    const map: Record<string, string> = {
      ogg: 'audio/ogg',
      mp3: 'audio/mpeg',
      mp4: 'audio/mp4',
      wav: 'audio/wav',
      webm: 'audio/webm',
      flac: 'audio/flac',
      m4a: 'audio/mp4',
      opus: 'audio/ogg; codecs=opus',
    }
    return map[ext] ?? 'application/octet-stream'
  }
}

// ─── Module-level helpers (exported for use in engine/channels) ───────────────

/**
 * Pick the best edge-tts neural voice for a given BCP-47 language code.
 * Falls back to English if the language is unknown.
 */
export function pickVoice(language: string): string {
  // Try exact match, then language prefix (e.g. 'zh-tw' → 'zh')
  return (
    VOICE_MAP[language] ??
    VOICE_MAP[language.split('-')[0]!] ??
    VOICE_MAP['en']!
  )
}

/**
 * Returns true if edge-tts CLI is on PATH and VOICE_ENABLED is not 'false'.
 */
export function isVoiceSupported(): boolean {
  if (process.env.VOICE_ENABLED === 'false') return false
  try {
    execFileSync('edge-tts', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * Returns true if ffmpeg is on PATH.
 */
export function isFfmpegAvailable(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * Truncate text to at most maxWords words, preserving whole words.
 */
function truncateToWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/)
  if (words.length <= maxWords) return text
  return words.slice(0, maxWords).join(' ') + '…'
}
