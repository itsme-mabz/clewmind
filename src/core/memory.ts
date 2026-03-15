import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'fs'
import { join } from 'path'
import type { TeamMemory, MemoryFact } from '../types.js'

// ─── Memory Store ──────────────────────────────────────────────────────────────
// One JSON file per team: DATA_DIR/{teamId}.json
// In-memory cache + atomic write (temp file → rename) prevents corruption.
//
// KEY FEATURE: "shared" scope facts are visible to ALL team members.
// User A tells the bot something → User B can query it. That's the differentiator.

// Stop-words to skip when extracting tags and scoring relevance
const STOP_WORDS = new Set([
  'a','an','the','and','or','but','in','on','at','to','for','of','with',
  'is','it','i','he','she','they','we','you','this','that','was','are',
  'be','have','has','had','will','do','did','not','no','my','me','his',
  'her','our','their','your','its','am','been','by','from','as','so',
  'if','up','out','about','can','just','get','what','how','when','there',
])

const MAX_CONTEXT_CHARS = 3200  // ~800 tokens (4 chars ≈ 1 token)
const MAX_QUERY_RESULTS = 15

export class MemoryStore {
  private dataDir: string
  private cache: Map<string, TeamMemory> = new Map()

  constructor(dataDir: string) {
    this.dataDir = dataDir
    mkdirSync(dataDir, { recursive: true })
  }

  // ─── 1. getOrCreateTeam ───────────────────────────────────────────────────

  getOrCreateTeam(teamId: string): TeamMemory {
    if (this.cache.has(teamId)) return this.cache.get(teamId)!

    const filePath = this.teamPath(teamId)
    if (existsSync(filePath)) {
      try {
        const data = JSON.parse(readFileSync(filePath, 'utf-8')) as TeamMemory
        this.cache.set(teamId, data)
        return data
      } catch {
        console.warn(`[Memory] Corrupt file for team ${teamId} — starting fresh`)
      }
    }

    const fresh: TeamMemory = { teamId, members: {}, facts: [] }
    this.cache.set(teamId, fresh)
    this.persist(fresh)
    return fresh
  }

  // ─── 2. addMember ─────────────────────────────────────────────────────────

  addMember(teamId: string, userId: string, name: string): void {
    const mem = this.getOrCreateTeam(teamId)

    if (mem.members[userId]) {
      // Update name if it changed (e.g. user renamed themselves)
      if (mem.members[userId]!.name !== name) {
        mem.members[userId]!.name = name
        this.persist(mem)
      }
      return
    }

    mem.members[userId] = { name, joinedAt: new Date().toISOString() }
    this.persist(mem)
  }

  // ─── 3. addFact ───────────────────────────────────────────────────────────

  addFact(
    teamId: string,
    userId: string,
    userName: string,
    content: string,
    scope: 'shared' | 'private' = 'shared',
    expiresAt?: string,
  ): MemoryFact {
    const mem = this.getOrCreateTeam(teamId)
    const ts = Date.now()

    const fact: MemoryFact = {
      id: `f_${ts}_${userId.slice(-4)}`,
      content,
      addedBy: userId,
      addedByName: userName,
      timestamp: new Date(ts).toISOString(),
      scope,
      tags: extractTags(content),
      expiresAt,
    }

    mem.facts.push(fact)
    this.persist(mem)
    return fact
  }

  // ─── 4. queryMemory ───────────────────────────────────────────────────────

  /**
   * Search shared facts (visible to all) + this user's own private facts.
   * Ranks by keyword overlap, breaks ties by recency.
   *
   * CRITICAL: shared facts from User A ARE visible to User B — that's the point.
   */
  queryMemory(teamId: string, query: string, userId: string): MemoryFact[] {
    const mem = this.getOrCreateTeam(teamId)
    const now = Date.now()

    // Enforce scope and strip expired facts
    const visible = mem.facts.filter((f) => {
      if (f.expiresAt && new Date(f.expiresAt).getTime() < now) return false
      return f.scope === 'shared' || f.addedBy === userId
    })

    if (visible.length === 0) return []

    const queryWords = tokenise(query)
    if (queryWords.length === 0) {
      // No keywords: fall back to most-recent
      return [...visible]
        .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
        .slice(0, MAX_QUERY_RESULTS)
    }

    const scored = visible.map((fact) => {
      const factTokens = new Set([
        ...tokenise(fact.content),
        ...fact.tags.map((t) => t.toLowerCase()),
      ])

      let score = 0
      for (const qw of queryWords) {
        if (factTokens.has(qw)) {
          score += 2           // exact word match
        } else {
          for (const fw of factTokens) {
            if (fw.includes(qw) || qw.includes(fw)) score += 1  // partial match
          }
        }
      }
      return { fact, score }
    })

    return scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || b.fact.timestamp.localeCompare(a.fact.timestamp))
      .slice(0, MAX_QUERY_RESULTS)
      .map((s) => s.fact)
  }

  // ─── 5. getContextForPrompt ───────────────────────────────────────────────

  /**
   * Builds the TEAM MEMORY block injected into the LLM system prompt.
   * Capped at ~800 tokens so it never blows the context window.
   */
  getContextForPrompt(teamId: string, userId: string, currentMessage: string): string {
    const facts = this.queryMemory(teamId, currentMessage, userId)
    if (facts.length === 0) return ''

    const lines = ['TEAM MEMORY (use this context to help answer):']
    let totalChars = lines[0]!.length

    for (const fact of facts) {
      const ago = relativeTime(fact.timestamp)
      const scope = fact.scope === 'private' ? ' [private]' : ''
      const line = `- ${fact.addedByName} said: "${fact.content}" (${ago})${scope}`

      if (totalChars + line.length + 1 > MAX_CONTEXT_CHARS) break
      lines.push(line)
      totalChars += line.length + 1
    }

    return lines.join('\n')
  }

  // ─── 6. extractFactsFromMessage ───────────────────────────────────────────

  /**
   * Runs after every message. Uses a fast LLM to detect storable facts.
   * Non-blocking — failures never break the main reply.
   */
  async extractFactsFromMessage(
    teamId: string,
    userId: string,
    userName: string,
    message: string,
    quickExtract: (prompt: string) => Promise<string>,
  ): Promise<void> {
    // Skip commands, very short messages, and pure questions
    if (message.trim().length < 10) return
    if (message.startsWith('/') || message.startsWith('!')) return
    if (/^\s*\?/.test(message)) return

    const prompt =
      'You are a memory extraction assistant. ' +
      'Given a chat message, decide if it contains a fact, event, preference, plan, ' +
      'or piece of information worth remembering for the team. ' +
      'If yes, extract it as ONE concise sentence (max 25 words, third person). ' +
      `If no, respond with exactly: NO_FACT\n\n` +
      `Message from ${userName}: "${message}"\n\nRespond with ONLY the extracted fact or NO_FACT.`

    try {
      const extracted = (await quickExtract(prompt)).trim()

      if (
        !extracted ||
        extracted.toUpperCase() === 'NO_FACT' ||
        extracted.toUpperCase().startsWith('NO_FACT')
      ) return

      this.addFact(teamId, userId, userName, extracted, 'shared')
      console.log(`[Memory] +fact [${teamId}]: "${extracted.slice(0, 70)}"`)
    } catch (err) {
      console.warn('[Memory] extractFactsFromMessage failed:', (err as Error).message)
    }
  }

  // ─── 7. getTeamSummary ────────────────────────────────────────────────────

  getTeamSummary(teamId: string): string {
    const mem = this.getOrCreateTeam(teamId)
    const now = Date.now()

    const members = Object.values(mem.members)
    const activeFacts = mem.facts.filter(
      (f) => !f.expiresAt || new Date(f.expiresAt).getTime() > now,
    )
    const recentFacts = [...activeFacts]
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, 5)

    const lines = [
      `Team: ${teamId}`,
      `Members (${members.length}): ${members.map((m) => m.name).join(', ') || 'none'}`,
      `Total memories: ${activeFacts.length}`,
    ]

    if (recentFacts.length > 0) {
      lines.push('\nRecent memories:')
      for (const f of recentFacts) {
        lines.push(`  • [${f.addedByName}] ${f.content} (${relativeTime(f.timestamp)})`)
      }
    }

    return lines.join('\n')
  }

  // ─── 8. deleteFact ────────────────────────────────────────────────────────

  /** Only the original author can delete a fact. Returns false if not found. */
  deleteFact(teamId: string, factId: string, requestingUserId: string): boolean {
    const mem = this.getOrCreateTeam(teamId)
    const idx = mem.facts.findIndex(
      (f) => f.id === factId && f.addedBy === requestingUserId,
    )
    if (idx === -1) return false
    mem.facts.splice(idx, 1)
    this.persist(mem)
    return true
  }

  // ─── 9. pruneExpired ──────────────────────────────────────────────────────

  pruneExpired(teamId: string): number {
    const mem = this.getOrCreateTeam(teamId)
    const now = Date.now()
    const before = mem.facts.length
    mem.facts = mem.facts.filter(
      (f) => !f.expiresAt || new Date(f.expiresAt).getTime() > now,
    )
    const removed = before - mem.facts.length
    if (removed > 0) this.persist(mem)
    return removed
  }

  // ─── Internal ─────────────────────────────────────────────────────────────

  private teamPath(teamId: string): string {
    // Sanitise to prevent path traversal / illegal filenames
    const safe = teamId.replace(/[^a-zA-Z0-9_-]/g, '_')
    return join(this.dataDir, `${safe}.json`)
  }

  /**
   * Atomic write: write to .tmp first, then rename into place.
   * On POSIX rename() is atomic — no half-written JSON visible to readers.
   */
  private persist(mem: TeamMemory): void {
    this.cache.set(mem.teamId, mem)
    const filePath = this.teamPath(mem.teamId)
    const tmpPath = `${filePath}.tmp`
    try {
      writeFileSync(tmpPath, JSON.stringify(mem, null, 2), 'utf-8')
      renameSync(tmpPath, filePath)
    } catch (err) {
      console.error(`[Memory] Failed to persist ${mem.teamId}:`, err)
    }
  }
}

// ─── Pure helpers ──────────────────────────────────────────────────────────────

/** Lowercase, strip punctuation, split, remove stop-words and short tokens. */
function tokenise(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
}

/**
 * Extract tags from fact content.
 * Includes: @mentions, #hashtags, capitalised proper nouns, top keywords.
 */
function extractTags(content: string): string[] {
  const explicit: string[] = []

  // @mentions and #tags
  for (const match of content.matchAll(/@(\w+)|#(\w+)/g)) {
    explicit.push((match[1] ?? match[2]!).toLowerCase())
  }

  // Capitalised words are likely proper nouns / names
  const properNouns = content
    .split(/\s+/)
    .filter((w) => w.length > 1 && /^[A-Z]/.test(w))
    .map((w) => w.replace(/[^a-zA-Z]/g, '').toLowerCase())
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w))

  const keywords = tokenise(content).slice(0, 8)

  return [...new Set([...explicit, ...properNouns, ...keywords])]
}

/**
 * Human-readable relative timestamp.
 * "just now" / "5 minutes ago" / "3 hours ago" / "yesterday" / "4 days ago" / date
 */
function relativeTime(isoTimestamp: string): string {
  const diffSec = Math.floor((Date.now() - new Date(isoTimestamp).getTime()) / 1000)

  if (diffSec < 60)     return 'just now'
  if (diffSec < 3600)   return `${Math.floor(diffSec / 60)} minutes ago`
  if (diffSec < 7200)   return '1 hour ago'
  if (diffSec < 86400)  return `${Math.floor(diffSec / 3600)} hours ago`
  if (diffSec < 172800) return 'yesterday'
  if (diffSec < 604800) return `${Math.floor(diffSec / 86400)} days ago`
  return new Date(isoTimestamp).toLocaleDateString()
}
