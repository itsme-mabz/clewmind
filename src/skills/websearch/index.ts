import type { Skill, SkillContext } from '../../types.js'

// ─── DuckDuckGo Instant Answer API types ──────────────────────────────────────

interface DdgResponse {
  Answer:         string
  AnswerType:     string
  AbstractText:   string
  AbstractURL:    string
  AbstractSource: string
  Definition:     string
  DefinitionURL:  string
  RelatedTopics:  Array<{
    Text?:     string
    FirstURL?: string
    Topics?:   Array<{ Text: string; FirstURL: string }>
  }>
  Results: Array<{ Text: string; FirstURL: string }>
  Type:    string   // A=article C=category D=disambiguation E=exclusive N=name
}

// ─── WebSearchSkill ───────────────────────────────────────────────────────────

export class WebSearchSkill implements Skill {
  readonly name        = 'websearch'
  readonly description = 'Search the web via DuckDuckGo Instant Answers (no API key needed)'

  // ── canHandle ──────────────────────────────────────────────────────────────
  //
  // Matches explicit search triggers to avoid intercepting general conversation.
  // "what is X" is restricted to factual lookups (capital, price, etc.) so it
  // doesn't steal questions that the LLM should answer from memory.

  canHandle(message: string, _context: SkillContext): boolean {
    const lower = message.toLowerCase().trim()
    return (
      /^(?:search|google)\b/i.test(lower)                                         ||
      lower.includes('search for')                                                 ||
      lower.includes('search karo')                                                ||
      lower.includes('dhoondho')                                                   ||
      lower.includes('look up')                                                    ||
      lower.includes('find out about')                                             ||
      lower.includes('ابحث')                                                       ||  // Arabic
      lower.includes('cherche')                                                    ||  // French
      /^who is\b/i.test(lower)                                                     ||
      // "what is the capital/population/price/weather/currency/…"
      /^what is\s+(?:the\s+)?(?:capital|population|price|weather|currency|flag|president|ceo|founder|latest|current|age|height)\b/i.test(lower)
    )
  }

  // ── execute ────────────────────────────────────────────────────────────────

  async execute(message: string, context: SkillContext): Promise<string> {
    const query = extractQuery(message)
    console.log(`[WebSearch] query="${query}" lang=${context.language}`)

    let data: DdgResponse
    try {
      const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      data = await res.json() as DdgResponse
    } catch (err) {
      console.warn('[WebSearch] DDG request failed:', (err as Error).message)
      return `I couldn't search for "${query}" right now. Please try again in a moment.`
    }

    return buildAnswer(data, query)
  }
}

// ─── Answer builder ───────────────────────────────────────────────────────────

function buildAnswer(data: DdgResponse, query: string): string {
  // 1. Direct computed answer (calculator, unit converter, timezone, etc.)
  if (data.Answer) {
    return data.Answer
  }

  // 2. Wikipedia / Wikidata abstract — most reliable for factual queries
  if (data.AbstractText) {
    const text   = truncateWords(data.AbstractText, 70)
    const source = data.AbstractSource ? ` — ${data.AbstractSource}` : ''
    const link   = data.AbstractURL    ? `\n${data.AbstractURL}`      : ''
    return `${text}${source}${link}`
  }

  // 3. Dictionary definition
  if (data.Definition) {
    const link = data.DefinitionURL ? `\n${data.DefinitionURL}` : ''
    return `${truncateWords(data.Definition, 70)}${link}`
  }

  // 4. First non-category related topic
  const topic = data.RelatedTopics?.find((t) => t.Text && !t.Topics)
  if (topic?.Text) {
    const link = topic.FirstURL ? `\n${topic.FirstURL}` : ''
    return `${truncateWords(topic.Text, 70)}${link}`
  }

  // 5. First result snippet
  const result = data.Results?.[0]
  if (result?.Text) {
    return `${truncateWords(result.Text, 70)}\n${result.FirstURL ?? ''}`
  }

  // 6. Nothing useful — guide user
  return (
    `I searched for "${query}" but couldn't find a quick answer. ` +
    `Try asking more specifically, or visit duckduckgo.com.`
  )
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function extractQuery(message: string): string {
  return message
    // English triggers
    .replace(/^(?:please\s+)?(?:search(?:\s+for)?|google|look\s+up|find(?:\s+out\s+about)?)\s+/i, '')
    // "who is / what is (the)" — leave the subject intact
    .replace(/^(?:who|what)\s+is\s+(?:the\s+)?/i, '')
    // Urdu triggers
    .replace(/^(?:dhoondho|search\s+karo)\s+/i, '')
    .trim() || message.trim()
}

function truncateWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/)
  return words.length <= maxWords
    ? text.trim()
    : words.slice(0, maxWords).join(' ') + '…'
}
