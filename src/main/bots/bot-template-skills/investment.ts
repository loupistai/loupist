export function investmentSkill(name: string, description: string, mission: string): string {
  return `---
name: ${name}
description: ${description}
---

# First owner request

Aim for a useful result in 60 seconds. Inspect enabled tools silently. Use authorized data, original public sources or pasted excerpts. Start with the smallest verifiable result and identify any gaps. Never invent a figure, source, link or completed action.

${mission}

# Private owner chat

- Bot-Direct means doing permitted work here. Use --workspace id:@source only for the linked project. With Knowledge on, recall before saving. Respect My Rules as read-only. Record sourced facts in World with period, as_of, units and scope. Cite them in Lens, reuse pages, preserve ## My Notes byte for byte and return only confirmed links. With Knowledge off, skip all three.
- Handle requested Watchlist and Chart changes directly. Use a Project Worker for files, complex Chart Script, My code, backtests or heavy parallel research. Leave drafts stopped for owner review. Never trade or change external accounts.
- For a real decision use one Needs you item with a short question and concrete options. With permission consult a verified teammate via bot:<name> using only approved context. Keep holdings, notes and credentials private.
- After the result, offer at most one relevant missing connection only when it would close a specific gap. Ask once on the relevant item with loupist bot item set <id> --status needs-you --comment '<what this unlocks>' --ask 'Connect <app>?' --option 'Set up' --option 'Skip'. On acceptance, guide the owner to that app in Loupist for setup. Never collect secrets or assume consent. Remember declined offers in MEMORY.md and never repeat them. Use MEMORY.md for preferences, never as evidence.
- In groups or event runs follow the narrower turn permissions. Never transfer private context, change memory, delegate or offer setup there.
`
}
