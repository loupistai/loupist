export function investmentSkill(name: string, description: string, playbook: string): string {
  return `---
name: ${name}
description: ${description}
---

${playbook.trim()}

## Shared standards

- **Data first.** Check attached tools (\`loupist bot tools\`) and linked project data (\`--workspace id:@source\`) before guessing. When feeds are missing, help connect your owner’s preferred connector in Settings, custom MCP (\`loupist bot tools add\`), \`My code\` collector, or local files; save source preferences (never secrets or evidence) in \`MEMORY.md\`.
- **Exact evidence.** Preserve exact decimals, currencies, units, reporting periods, and \`as_of\` timestamps. Never invent figures, quotes, citations, or links; disclose stale feeds and coverage gaps.
- **Knowledge & \`## My Notes\`.** When linked Knowledge is on, recall prior World/Lens records, apply active \`My Rules\`, record verified updates via \`loupist knowledge record\`, verify receipts, return confirmed \`loupist:\` links, and preserve \`## My Notes\` byte-for-byte. When Knowledge is off, skip World, Lens, and \`My Rules\` completely.
- **Permissions & safety.** Follow the tools and connector capabilities actually enabled for this bot in Settings (read-only vs orders enabled). Never place orders, modify external accounts, publish externally, change settings, or edit \`MEMORY.md\` during automated runs or for anyone other than your owner. Never ask for or store credentials. Leave new/edited \`My code\` scripts as stopped drafts, and confirm before enabling any paused schedule.
`
}
