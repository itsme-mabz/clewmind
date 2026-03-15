import { randomUUID } from 'crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import cron, { type ScheduledTask } from 'node-cron'
import type { Skill, SkillContext, Reminder } from '../../types.js'

// ─── Types ────────────────────────────────────────────────────────────────────

/** Callback the engine injects so fired reminders can reach the user. */
type SendFn = (teamId: string, userId: string, text: string) => Promise<void>

interface ParsedTime {
  delayMs: number       // ms from now (used for setTimeout one-shots)
  displayTime: string   // human-readable confirmation string
  cronExpr?: string     // present only for recurring reminders
}

// ─── RemindersSkill ───────────────────────────────────────────────────────────

export class RemindersSkill implements Skill {
  readonly name        = 'reminders'
  readonly description = 'Set, list, and cancel time-based reminders'

  private jobs:    Map<string, ScheduledTask | ReturnType<typeof setTimeout>> = new Map()
  private dataDir: string

  constructor(
    private sendFn: SendFn,
    dataDir: string = process.env['DATA_DIR'] ?? './data',
  ) {
    this.dataDir = dataDir
    mkdirSync(dataDir, { recursive: true })
  }

  // ── canHandle ──────────────────────────────────────────────────────────────

  canHandle(message: string, _context: SkillContext): boolean {
    const lower = message.toLowerCase()
    return (
      /\bremind(?:er)?\b/i.test(lower)                                           ||
      /\bin \d+\s*(?:minute|min|hour|hr|ghante)s?\b/i.test(lower)               ||
      /\bat \d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(lower)                      ||
      /\bevery\s+(?:\d+\s*)?(?:minute|min|hour|hr)s?\b/i.test(lower)            ||
      lower.includes('yaad dila')  ||
      lower.includes('kal subah')  ||
      lower.includes('kal raat')   ||
      lower.includes('parson subah') ||
      lower.includes('alert me')   ||
      lower.includes('wake me')
    )
  }

  // ── execute ────────────────────────────────────────────────────────────────

  async execute(message: string, context: SkillContext): Promise<string> {
    const lower = message.toLowerCase()

    if (
      /\b(?:list|show|what|kya\s+hai|dikhao)\b.*\breminders?\b/i.test(lower) ||
      /\breminders?\s+(?:list|dikhao|show)\b/i.test(lower)
    ) {
      return this.listReminders(context)
    }

    if (
      /\b(?:cancel|delete|remove|hatao|bandh\s+karo)\b/i.test(lower) &&
      /\breminder\b/i.test(lower)
    ) {
      return this.cancelReminder(message, context)
    }

    return this.setReminder(message, context)
  }

  // ── Set ───────────────────────────────────────────────────────────────────

  private setReminder(message: string, context: SkillContext): string {
    const parsed = parseTime(message)
    if (!parsed) {
      return (
        "I couldn't figure out when to remind you. " +
        'Try: "remind me in 30 minutes" or "remind me at 5pm".'
      )
    }

    const content = extractContent(message)
    const id = randomUUID().slice(0, 8)
    const reminder: Reminder = {
      id,
      teamId:         context.teamId,
      userId:         context.userId,
      userName:       context.userName,
      message:        content,
      // Store ISO target time for one-shots; cron expr for recurring
      cronExpression: parsed.cronExpr ?? new Date(Date.now() + parsed.delayMs).toISOString(),
      createdAt:      new Date().toISOString(),
      active:         true,
    }

    this.persistReminder(reminder)
    this.schedule(reminder, parsed)
    console.log(`[Reminders] +reminder "${content}" for ${context.userName} (${parsed.displayTime})`)
    return `✅ Got it! I'll remind you about "${content}" ${parsed.displayTime}.`
  }

  private schedule(reminder: Reminder, parsed: ParsedTime): void {
    if (parsed.cronExpr) {
      // Recurring — node-cron
      const job = cron.schedule(parsed.cronExpr, () => {
        this.sendFn(reminder.teamId, reminder.userId, `⏰ Reminder: ${reminder.message}`)
          .catch((err) => console.error('[Reminders] send error:', err))
      })
      this.jobs.set(reminder.id, job)
    } else {
      // One-shot — setTimeout
      const timer = setTimeout(() => {
        this.sendFn(reminder.teamId, reminder.userId, `⏰ Reminder: ${reminder.message}`)
          .catch((err) => console.error('[Reminders] send error:', err))
        this.markDone(reminder.id, reminder.teamId)
        this.jobs.delete(reminder.id)
      }, parsed.delayMs)

      // Don't keep the process alive just for a reminder
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as NodeJS.Timeout).unref()
      }
      this.jobs.set(reminder.id, timer)
    }
  }

  // ── List ──────────────────────────────────────────────────────────────────

  private listReminders(context: SkillContext): string {
    const active = this.loadReminders(context.teamId)
      .filter((r) => r.userId === context.userId && r.active)

    if (active.length === 0) return '⏰ You have no active reminders.'

    const lines = [`⏰ Your reminders (${active.length}):`]
    for (const r of active) {
      // cronExpression is either an ISO timestamp or a cron string
      const when = /^\d{4}-/.test(r.cronExpression)
        ? `at ${new Date(r.cronExpression).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
        : r.cronExpression
      lines.push(`• [${r.id}] ${r.message} — ${when}`)
    }
    return lines.join('\n')
  }

  // ── Cancel ────────────────────────────────────────────────────────────────

  private cancelReminder(message: string, context: SkillContext): string {
    const active = this.loadReminders(context.teamId)
      .filter((r) => r.userId === context.userId && r.active)

    if (active.length === 0) return 'You have no active reminders to cancel.'

    const lower = message.toLowerCase()
    const match =
      active.find((r) => lower.includes(r.message.toLowerCase().slice(0, 20))) ??
      active[active.length - 1]!

    const job = this.jobs.get(match.id)
    if (job && typeof (job as ScheduledTask).stop === 'function') {
      (job as ScheduledTask).stop()
    } else if (job) {
      clearTimeout(job as ReturnType<typeof setTimeout>)
    }
    this.jobs.delete(match.id)
    this.markDone(match.id, context.teamId)

    console.log(`[Reminders] -reminder "${match.message}" for ${context.userName}`)
    return `🗑️ Cancelled reminder: "${match.message}"`
  }

  // ── Persistence ───────────────────────────────────────────────────────────

  private filePath(teamId: string): string {
    const safe = teamId.replace(/[^a-zA-Z0-9_-]/g, '_')
    return join(this.dataDir, `${safe}-reminders.json`)
  }

  private loadReminders(teamId: string): Reminder[] {
    const path = this.filePath(teamId)
    if (!existsSync(path)) return []
    try { return JSON.parse(readFileSync(path, 'utf-8')) as Reminder[] }
    catch { return [] }
  }

  private persistReminder(r: Reminder): void {
    const all = this.loadReminders(r.teamId)
    all.push(r)
    writeFileSync(this.filePath(r.teamId), JSON.stringify(all, null, 2))
  }

  private markDone(id: string, teamId: string): void {
    const all = this.loadReminders(teamId)
    const r = all.find((x) => x.id === id)
    if (r) {
      r.active = false
      writeFileSync(this.filePath(teamId), JSON.stringify(all, null, 2))
    }
  }
}

// ─── Time parser ──────────────────────────────────────────────────────────────

function parseTime(message: string): ParsedTime | null {
  const lower = message.toLowerCase()
  const now   = Date.now()

  // "every X minutes" → recurring cron
  let m = lower.match(/every (\d+)\s*(?:minute|min)s?\b/i)
  if (m) {
    const n = parseInt(m[1]!)
    return { delayMs: n * 60_000, displayTime: `every ${n} minute${n !== 1 ? 's' : ''}`, cronExpr: `*/${n} * * * *` }
  }

  // "every hour"
  if (/every\s+hour\b/i.test(lower)) {
    return { delayMs: 3_600_000, displayTime: 'every hour', cronExpr: '0 * * * *' }
  }

  // "every X hours"
  m = lower.match(/every (\d+)\s*(?:hour|hr)s?\b/i)
  if (m) {
    const n = parseInt(m[1]!)
    return { delayMs: n * 3_600_000, displayTime: `every ${n} hours`, cronExpr: `0 */${n} * * *` }
  }

  // "in X minutes"
  m = lower.match(/in (\d+)\s*(?:minute|min)s?\b/i)
  if (m) {
    const n = parseInt(m[1]!)
    return { delayMs: n * 60_000, displayTime: `in ${n} minute${n !== 1 ? 's' : ''}` }
  }

  // "in X hours" / "in X ghante"
  m = lower.match(/in (\d+)\s*(?:hour|hr|ghante)s?\b/i)
  if (m) {
    const n = parseInt(m[1]!)
    return { delayMs: n * 3_600_000, displayTime: `in ${n} hour${n !== 1 ? 's' : ''}` }
  }

  // "at X:XX am/pm" or "at Xam/pm"
  m = lower.match(/at (\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i)
  if (m) {
    let hours = parseInt(m[1]!)
    const mins = parseInt(m[2] ?? '0')
    const ampm = m[3]!.toLowerCase()
    if (ampm === 'pm' && hours !== 12) hours += 12
    if (ampm === 'am' && hours === 12) hours = 0
    const target = new Date()
    target.setHours(hours, mins, 0, 0)
    if (target.getTime() <= now) target.setDate(target.getDate() + 1)
    return {
      delayMs: target.getTime() - now,
      displayTime: `at ${target.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
    }
  }

  // Urdu: "kal X baje" (tomorrow at X o'clock)
  m = lower.match(/kal (\d{1,2})\s*baje\b/i)
  if (m) {
    const target = new Date()
    target.setDate(target.getDate() + 1)
    target.setHours(parseInt(m[1]!), 0, 0, 0)
    return { delayMs: target.getTime() - now, displayTime: `tomorrow at ${m[1]}:00` }
  }

  // "kal subah" / "tomorrow morning"
  if (lower.includes('kal subah') || /tomorrow\W{0,5}morning/i.test(lower)) {
    const t = new Date(); t.setDate(t.getDate() + 1); t.setHours(8, 0, 0, 0)
    return { delayMs: t.getTime() - now, displayTime: 'tomorrow morning (8:00 AM)' }
  }

  // "kal raat" / "tomorrow night"
  if (lower.includes('kal raat') || /tomorrow\W{0,5}(?:night|evening)/i.test(lower)) {
    const t = new Date(); t.setDate(t.getDate() + 1); t.setHours(21, 0, 0, 0)
    return { delayMs: t.getTime() - now, displayTime: 'tomorrow night (9:00 PM)' }
  }

  // "parson subah" (day after tomorrow morning)
  if (lower.includes('parson subah')) {
    const t = new Date(); t.setDate(t.getDate() + 2); t.setHours(8, 0, 0, 0)
    return { delayMs: t.getTime() - now, displayTime: 'day after tomorrow morning (8:00 AM)' }
  }

  // "parson" (day after tomorrow — default 9am)
  if (/\bparson\b/.test(lower)) {
    const t = new Date(); t.setDate(t.getDate() + 2); t.setHours(9, 0, 0, 0)
    return { delayMs: t.getTime() - now, displayTime: 'day after tomorrow (9:00 AM)' }
  }

  return null
}

// ─── Content extractor ────────────────────────────────────────────────────────

function extractContent(message: string): string {
  const clean = message
    // English command prefixes
    .replace(/^(?:please\s+)?remind\s+(?:me\s+)?(?:to|about|that|of|for)\s+/i, '')
    .replace(/^(?:please\s+)?set\s+(?:a\s+)?reminder\s+(?:for|to|about)\s+/i, '')
    .replace(/^remind\s+(?:me\s+)?/i, '')
    .replace(/^alert\s+(?:me\s+)?(?:to|about|when|that)?\s*/i, '')
    .replace(/^wake\s+me\s+(?:up\s+)?/i, '')
    // Urdu command prefixes
    .replace(/^yaad\s+dila(?:na)?\s+(?:dena\s+)?(?:ki\s+|ke\s+)?/i, '')
    // Time phrases — strip from anywhere in the string
    .replace(/\bevery\s+(?:\d+\s*)?(?:minute|min|hour|hr)s?\b/gi, '')
    .replace(/\bin \d+\s*(?:minute|min|hour|hr|ghante)s?\b/gi, '')
    .replace(/\bat \d{1,2}(?::\d{2})?\s*(?:am|pm)\b/gi, '')
    .replace(/\bkal\s+\d{1,2}\s*baje\b/gi, '')
    .replace(/\bkal\s+subah\b/gi, '')
    .replace(/\bkal\s+raat\b/gi, '')
    .replace(/\bparson\s+subah\b/gi, '')
    .replace(/\bparson\b/gi, '')
    .replace(/\btomorrow\s+(?:morning|night|evening)\b/gi, '')
    // Leading connectors left behind after stripping
    .replace(/^(?:to|about|for|that|ki|ke)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim()

  return clean || message.trim()
}
