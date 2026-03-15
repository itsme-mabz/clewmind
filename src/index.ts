import 'dotenv/config'
import { Engine, loadConfig } from './core/engine.js'
import { isVoiceSupported } from './core/voice.js'

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const config = loadConfig()

  // Fail fast with a clear message if the required API key is absent
  if (!config.groqApiKey) {
    console.error(
      '\nERROR: GROQ_API_KEY is not set.\n' +
      'Copy .env.example to .env and fill in your Groq API key, then try again.\n',
    )
    process.exit(1)
  }

  const engine = new Engine(config)

  // ── Graceful shutdown ───────────────────────────────────────────────────────
  let stopping = false

  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return
    stopping = true
    process.stdout.write(`\n[${signal}] Shutting down ClewMind…\n`)
    try {
      await engine.stop()
    } catch (err) {
      console.error('Error during shutdown:', (err as Error).message)
    }
    process.exit(0)
  }

  process.on('SIGINT',  () => { void shutdown('SIGINT')  })
  process.on('SIGTERM', () => { void shutdown('SIGTERM') })

  // ── Start all channels ──────────────────────────────────────────────────────
  await engine.start()

  // ── Banner — printed after all channels are confirmed up ───────────────────
  process.stdout.write(buildBanner(config))
}

// ─── Startup banner ───────────────────────────────────────────────────────────

function buildBanner(config: ReturnType<typeof loadConfig>): string {
  const I   = 43             // inner width between the ║ characters
  const bar = '═'.repeat(I)

  // Pad content to inner width, wrap with box-drawing chars
  const row = (text: string): string => '║' + text.padEnd(I) + '║'

  // Status strings — keep each ≤ 29 chars so the box stays aligned
  const voiceStatus   = isVoiceSupported()                   ? '✓ edge-tts'    : '✗ edge-tts missing'
  const discordStatus = config.discordBotToken               ? '✓ configured'  : '✗ not configured'
  const waStatus      = process.env['WHATSAPP_SESSION_NAME'] ? '✓ enabled'     : '✗ not configured'
  const skillCount    = 3  // reminders · notes · websearch

  return [
    '',
    `╔${bar}╗`,
    row('  🧠 ClewMind v0.1.0'),
    row('  Voice-first AI · Shared Team Memory'),
    `╠${bar}╣`,
    row(`  Web UI:     http://localhost:${config.webPort}`),
    row(`  Discord:    ${discordStatus}`),
    row(`  WhatsApp:   ${waStatus}`),
    row(`  Skills:     ${skillCount} loaded`),
    row(`  Voice TTS:  ${voiceStatus}`),
    `╚${bar}╝`,
    '',
  ].join('\n') + '\n'
}

// ─── Entry ────────────────────────────────────────────────────────────────────

main().catch((err: unknown) => {
  console.error('\nFatal error:', (err as Error).message ?? err)
  process.exit(1)
})
