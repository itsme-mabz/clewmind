import type { Skill, SkillContext } from '../types.js'

// ─── Skill Router ──────────────────────────────────────────────────────────────
// Loads all registered skills and routes incoming messages to the first match.

export class SkillRouter {
  private skills: Skill[] = []

  /**
   * Register a skill with the router.
   */
  register(skill: Skill): void {
    this.skills.push(skill)
    console.log(`[SkillRouter] Registered skill: ${skill.name}`)
  }

  /**
   * Register multiple skills at once.
   */
  registerAll(skills: Skill[]): void {
    for (const skill of skills) this.register(skill)
  }

  /**
   * Find the first skill that claims it can handle this message.
   * Returns undefined if no skill matches (caller should fall back to LLM).
   */
  route(message: string, context: SkillContext): Skill | undefined {
    return this.skills.find((skill) => skill.canHandle(message, context))
  }

  /**
   * Execute the first matching skill, or return null if none match.
   * TODO: Add logging / telemetry around skill execution
   * TODO: Wrap execution in try/catch and return a graceful error string
   */
  async dispatch(message: string, context: SkillContext): Promise<string | null> {
    const skill = this.route(message, context)
    if (!skill) return null

    // TODO: log skill invocation
    return skill.execute(message, context)
  }

  /**
   * List all registered skill names and descriptions (for help commands).
   */
  listSkills(): Array<{ name: string; description: string }> {
    return this.skills.map((s) => ({ name: s.name, description: s.description }))
  }
}
