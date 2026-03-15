import { randomUUID } from 'crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import type { Skill, SkillContext, Note } from '../../types.js'

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Callback injected by the engine so notes are also registered as shared
 * team memory facts (appear in /memory and the web sidebar).
 */
type AddFactFn = (
  teamId:   string,
  userId:   string,
  userName: string,
  content:  string,
) => void

// ─── NotesSkill ───────────────────────────────────────────────────────────────

export class NotesSkill implements Skill {
  readonly name        = 'notes'
  readonly description = 'Save and retrieve shared team notes and shopping lists'

  private dataDir: string

  constructor(
    private addFact: AddFactFn,
    dataDir: string = process.env['DATA_DIR'] ?? './data',
  ) {
    this.dataDir = dataDir
    mkdirSync(dataDir, { recursive: true })
  }

  // ── canHandle ──────────────────────────────────────────────────────────────

  canHandle(message: string, _context: SkillContext): boolean {
    const lower = message.toLowerCase()
    return (
      /\bnote\s*:/i.test(lower)                                                     ||
      /^note\b/i.test(lower)                                                        ||
      lower.includes('save note')                                                   ||
      lower.includes('save this')                                                   ||
      lower.includes('jot down')                                                    ||
      /^remember\s+that\b/i.test(lower)                                             ||
      lower.includes('yaad rakhna')                                                 ||
      lower.includes('note karo')                                                   ||
      lower.includes('shopping list')                                               ||
      lower.includes('grocery list')                                                ||
      lower.includes('add to list')                                                 ||
      lower.includes('add to my list')                                              ||
      lower.includes('list mein add')                                               ||
      /^(?:show|list|what\s+are)\s+(?:our\s+|my\s+|the\s+)?notes?\b/i.test(lower) ||
      /\bnotes?\s+(?:dikhao|show|list)\b/i.test(lower)
    )
  }

  // ── execute ────────────────────────────────────────────────────────────────

  async execute(message: string, context: SkillContext): Promise<string> {
    const lower = message.toLowerCase()

    // Query: "show notes", "list notes", "what are our notes", shopping list query
    if (
      /^(?:show|list|what\s+are)\s+(?:our\s+|my\s+|the\s+)?notes?\b/i.test(lower) ||
      /\bnotes?\s+(?:dikhao|show|list)\b/i.test(lower)                             ||
      (/\bshopping\s+list\b/i.test(lower) &&
       /\b(?:kya\s+hai|what|show|list|dikhao)\b/i.test(lower))
    ) {
      return this.listNotes(message, context)
    }

    // Delete: "delete note X"
    if (/\b(?:delete|remove|hatao)\b.*\bnote\b/i.test(lower)) {
      return this.deleteNote(message, context)
    }

    // Default: save
    return this.saveNote(message, context)
  }

  // ── Save ──────────────────────────────────────────────────────────────────

  private saveNote(message: string, context: SkillContext): string {
    const content = extractNoteContent(message)
    if (!content) {
      return (
        'What would you like me to note? ' +
        'Try: "note: buy groceries" or "remember that the meeting is at 3pm".'
      )
    }

    const tags: string[] = ['note']
    if (/shopping|grocery|groceries/i.test(message)) tags.push('shopping')
    if (/todo|to-do|task/i.test(message))             tags.push('todo')

    const note: Note = {
      id:        randomUUID().slice(0, 8),
      teamId:    context.teamId,
      userId:    context.userId,
      userName:  context.userName,
      title:     '',
      content,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tags,
    }

    this.persistNote(note)
    // Surface in shared team memory so /memory and sidebar show it
    this.addFact(context.teamId, context.userId, context.userName, `Note: ${content}`)

    console.log(`[Notes] +note [${context.teamId}] "${content.slice(0, 60)}"`)
    return `📝 Got it! Saved for the team: "${content}"`
  }

  // ── List ──────────────────────────────────────────────────────────────────

  private listNotes(message: string, context: SkillContext): string {
    const all = this.loadNotes(context.teamId)
    if (all.length === 0) return '📝 No notes saved yet for this team.'

    const isShoppingQuery = /shopping|groceries/i.test(message)
    const filtered = isShoppingQuery
      ? all.filter((n) => n.tags.includes('shopping'))
      : all

    if (isShoppingQuery && filtered.length === 0) {
      return '🛒 Your shopping list is empty.'
    }

    // Show most recent 10, newest first
    const shown  = filtered.slice(-10).reverse()
    const header = isShoppingQuery
      ? `🛒 Shopping list (${filtered.length} item${filtered.length !== 1 ? 's' : ''}):`
      : `📝 Team notes (${all.length} total, last ${shown.length} shown):`

    const lines = [header]
    for (const n of shown) {
      const date = new Date(n.createdAt).toLocaleDateString()
      lines.push(`• [${n.userName}] ${n.content} (${date})`)
    }
    return lines.join('\n')
  }

  // ── Delete ────────────────────────────────────────────────────────────────

  private deleteNote(message: string, context: SkillContext): string {
    const mine = this.loadNotes(context.teamId).filter((n) => n.userId === context.userId)
    if (mine.length === 0) return "You don't have any notes to delete."

    const lower = message.toLowerCase()
    const match =
      mine.find((n) => lower.includes(n.content.toLowerCase().slice(0, 20))) ??
      mine[mine.length - 1]!

    const remaining = this.loadNotes(context.teamId).filter((n) => n.id !== match.id)
    writeFileSync(this.filePath(context.teamId), JSON.stringify(remaining, null, 2))

    console.log(`[Notes] -note [${context.teamId}] "${match.content.slice(0, 60)}"`)
    return `🗑️ Deleted note: "${match.content}"`
  }

  // ── Persistence ───────────────────────────────────────────────────────────

  private filePath(teamId: string): string {
    const safe = teamId.replace(/[^a-zA-Z0-9_-]/g, '_')
    return join(this.dataDir, `${safe}-notes.json`)
  }

  private loadNotes(teamId: string): Note[] {
    const path = this.filePath(teamId)
    if (!existsSync(path)) return []
    try { return JSON.parse(readFileSync(path, 'utf-8')) as Note[] }
    catch { return [] }
  }

  private persistNote(note: Note): void {
    const all = this.loadNotes(note.teamId)
    all.push(note)
    writeFileSync(this.filePath(note.teamId), JSON.stringify(all, null, 2))
  }
}

// ─── Content extractor ────────────────────────────────────────────────────────

function extractNoteContent(message: string): string {
  return message
    // "note: <content>" / "note <content>"
    .replace(/^note\s*:\s*/i, '')
    .replace(/^note\s+/i, '')
    // "save note: <content>" / "save note <content>"
    .replace(/^save\s+note\s*:\s*/i, '')
    .replace(/^save\s+note\s+/i, '')
    // "save this: <content>"
    .replace(/^save\s+this\s*:?\s*/i, '')
    // "jot down <content>"
    .replace(/^jot\s+down\s*/i, '')
    // "remember that <content>"
    .replace(/^remember\s+that\s+/i, '')
    // "add to [shopping/grocery/todo] list: <content>"
    .replace(/^add\s+(?:to\s+)?(?:my\s+|the\s+)?(?:shopping|grocery|todo|to-do)?\s*list\s*:?\s*/i, '')
    .replace(/^add\s+(?:to\s+)?(?:my\s+)?list\s*:?\s*/i, '')
    // Urdu
    .replace(/^yaad\s+rakhna\s+(?:ki\s+|ke\s+)?/i, '')
    .replace(/^note\s+karo\s*:?\s*/i, '')
    .replace(/^list\s+mein\s+add\s+(?:karo\s+)?:?\s*/i, '')
    .trim()
}
