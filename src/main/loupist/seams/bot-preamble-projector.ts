import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import { productCopy } from '../../../shared/i18n/product-copy'

export const BOT_LOUPIST_CLI = 'loupist'

export const WRITE_SOUL_RULE =
  '- Change SOUL.md only when your owner asks you to change how you work. Read it first and preserve all other instructions, including any "## Never" section.'

export const APPEND_SOUL_RULE =
  '- Change SOUL.md only when your owner asks you to change how you work. Read it first and add only the requested instructions. Preserve all other content, including any "## Never" section.'

const DESKTOP_KEEP_REPLIES =
  '- Keep replies in Loupist. Link local reports here. Only publish or send anything outside this workspace when explicitly asked.'
const DESKTOP_AUTOMATIONS_TOOL = `- For a schedule or reminder use \`${BOT_LOUPIST_CLI} automations create --bot <your name> ...\`. For a local event, read \`${BOT_LOUPIST_CLI} skills get loupist-automation\` and help the owner use Assign to bot at its source. Never claim a rule is active without confirmation.`
const DESKTOP_RULES_HEAD = [
  '- Keep the final answer in the chat that woke you.',
  '- Use one automation per request. For a one-time reminder use `--once --by <ISO time>` with the correct local offset. Confirm when it will run. Never install a separate scheduler.',
  '- Use only available tools. If a service requires sign-in, report its instructions to your owner. Never ask for tokens or work around a refusal. Approve, request changes or merge only when your owner asks.'
]
const DESKTOP_FIRST_RUN_REPEAT =
  "- When the work should repeat, check for an existing schedule first, then ask before enabling it or creating one. When Loupist's first message names workspaces your owner made you for, offer to take them over now, in one line."

function brandAgentPreamble(text: string): string {
  return productCopy(text)
    .replaceAll('skills get orca-cli', 'skills get loupist-cli')
    .replaceAll('[Orca rules update]', '[Loupist rules update]')
    .replaceAll('(#orca)', '(#research)')
    .replaceAll("Nora's reply in #orca", "Nora's reply in #research")
    .replaceAll('a Orca ', 'a Loupist ')
    .replaceAll('an Orca window', 'a Loupist window')
    .replaceAll('an Orca CLI command', 'a Loupist CLI command')
    .replaceAll('an Orca restart', 'a Loupist restart')
}

export function projectLoupistBotTools(tools: readonly string[]): string[] {
  const branded = tools.map(brandAgentPreamble)
  if (product.hostedServicesEnabled) {
    return branded
  }
  return [
    DESKTOP_KEEP_REPLIES,
    DESKTOP_AUTOMATIONS_TOOL,
    ...branded.filter((line) => line.startsWith('- MCP servers')),
    '- On GitHub and MCP writes for other people, include “asked by <name> via <Bot>”.'
  ]
}

export function projectLoupistBotGuides(guides: readonly string[]): string[] {
  const branded = guides.map(brandAgentPreamble)
  return product.hostedServicesEnabled
    ? branded
    : branded.filter((line) => !line.startsWith('- ') || /^- `(?:items|takeover)`/.test(line))
}

export function projectLoupistBotRules(rules: readonly string[]): string[] {
  const branded = rules.map(brandAgentPreamble)
  if (product.hostedServicesEnabled) {
    return branded
  }
  return [
    ...DESKTOP_RULES_HEAD,
    ...branded
      .filter((line) => !line.startsWith('- Automations & waits:') && !line.includes('watch-pr'))
      .map((line) =>
        line.startsWith('- Silence & outputs:') ? line.split(' Long text goes')[0] : line
      )
  ]
}

export function projectLoupistFirstRunText(baseText: string): string {
  const lines = brandAgentPreamble(baseText).split('\n')
  if (product.hostedServicesEnabled) {
    return lines.join('\n')
  }
  return lines
    .map((line) =>
      line.startsWith('- Offer only what the work needs') ? DESKTOP_FIRST_RUN_REPEAT : line
    )
    .join('\n')
}

export function projectLoupistBotText(text: string): string {
  return brandAgentPreamble(text).replace(', `slack`', '')
}
