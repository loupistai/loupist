import {
  BOT_CREATE_OFFER_PRESENTATION,
  type BotCreateOffer,
  type BotCreateOfferRecord,
  type BotProposal,
  type BotProposalSeed
} from './bot-proposal-contract'
export * from './bot-proposal-contract'
// A new bot, proposed before it exists: by a template or by a bot's
// `orca bot create --offer` card. The prefilled New bot dialog edits one, and bots.create makes it.
import type { AgentJournalPlainStatusItem } from '../agent-session/journal/agent-session-journal-types'
import type { BotCreateParams } from '../rpc-contract/bots-params'
import { isBotMascotId, mascotAvatar } from '../bot-avatar'
import type { Bot, BotAgent } from '../bot-types'
import { tuiAgentDisplayName } from '../agent-launch/catalog/tui-agent-display-names'
import type { BotLaunch } from './bot-launch'
import {
  BOT_CONNECTOR_NAMES,
  type BotTemplate,
  botTemplate,
  isLoupistInvestmentTemplateId,
  isLegacyBotTemplateId
} from './bot-templates'
import {
  INVESTMENT_BOUNDARY_LINE,
  isLoupistTemplateSoul,
  loupistTemplateSoul,
  loupistTemplateSoulTail
} from './bot-template-catalog/loupist-souls'
import { escapeRegex } from '../text/regex-escaping'

// Hosts before the 1,000 limit refuse more with a schema error naming this one.
const OLDER_HOST_PURPOSE_MAX_LENGTH = 200

/** Whether a host refused a create only because it is older and checks the earlier 200 limit. */
export function refusedForOlderHostPurposeLimit(
  code: string | undefined,
  message: string,
  purpose: string | undefined
): boolean {
  return (
    code === 'invalid_argument' &&
    (purpose?.length ?? 0) > OLDER_HOST_PURPOSE_MAX_LENGTH &&
    message.includes(`<=${OLDER_HOST_PURPOSE_MAX_LENGTH}`)
  )
}

/** A template as a proposal, for the owner to edit before creating. */
export function templateProposal(
  template: BotTemplate,
  overrides: Partial<BotProposal> = {}
): BotProposal {
  return {
    name: template.name,
    mascot: template.mascot,
    purpose: template.line,
    watches: template.watches,
    does: template.does,
    reports: template.reports,
    templateId: template.id,
    ...overrides
  }
}

export function proposalSeed({
  purpose,
  watches,
  does,
  reports,
  automations,
  templateId
}: BotProposalSeed): BotProposalSeed {
  return {
    purpose,
    ...(watches ? { watches } : {}),
    ...(does ? { does } : {}),
    ...(reports ? { reports } : {}),
    ...(automations?.length ? { automations } : {}),
    ...(templateId ? { templateId } : {})
  }
}

/** Where the bot is made: whether that host applies template packages (`bots.templates.v2`), and the
 *  template skills the owner kept (absent: all of them). */
export type ProposalCreateTarget = {
  templatePackages: boolean
  connectorIds?: readonly string[]
  skills?: readonly string[]
  /** The template's name as this client shows it, when it proposed the bot's name in that language. */
  templateNameShown?: string
  /** From a bot's card: that card. */
  fromOffer?: BotCreateParams['fromOffer']
}

/** The one bots.create request every proposal makes. An older host gets the seed only, and a templateId
 *  only if its enum has it (any other would fail the whole create). */
export function proposalCreateParams(
  proposal: BotProposal,
  agent: BotAgent,
  target: ProposalCreateTarget
): BotCreateParams {
  const template = botTemplate(proposal.templateId)
  const keepId =
    !proposal.templateId || target.templatePackages || isLegacyBotTemplateId(proposal.templateId)
  const seed = proposalSeed(keepId ? proposal : { ...proposal, templateId: undefined })
  return {
    name: proposal.name.trim(),
    agent,
    ...(agent === proposal.agent && proposal.launch ? { launch: proposal.launch } : {}),
    ...(proposal.mascot && isBotMascotId(proposal.mascot)
      ? { avatar: mascotAvatar(proposal.mascot) }
      : {}),
    ...(proposal.worktrees?.length ? { handOff: proposal.worktrees } : {}),
    seed,
    ...(template && target.templatePackages
      ? {
          fromTemplate: {
            id: template.id,
            ...(template.connectorSlots && target.connectorIds
              ? { connectorIds: [...target.connectorIds] }
              : {}),
            skills: [...(target.skills ?? template.skills)]
          }
        }
      : {}),
    ...(template && target.templateNameShown
      ? { templateNameShown: target.templateNameShown }
      : {}),
    ...(target.fromOffer ? { fromOffer: target.fromOffer } : {})
  }
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

// Names that keep their capital mid-sentence ("Watches Linear projects", "Watches your Orca workspaces").
const PROPER_NAMES = new Set([...Object.values(BOT_CONNECTOR_NAMES), 'Loupist'])
const midSentence = (text: string): string =>
  PROPER_NAMES.has(text.split(' ', 1)[0] ?? '')
    ? text
    : text.charAt(0).toLowerCase() + text.slice(1)
const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`)

/** What a template's bot watches, does and reports, as the plain sentences New bot's identity box shows. */
export function proposalIdentity({
  watches,
  does,
  reports
}: Pick<BotProposal, 'watches' | 'does' | 'reports'>): string {
  return [
    watches ? `Watches ${midSentence(oneLine(watches))}` : null,
    does ? oneLine(does) : null,
    reports ? `Reports ${midSentence(oneLine(reports))}` : null
  ]
    .filter((entry): entry is string => entry !== null)
    .map(sentence)
    .join(' ')
}

const LEGACY_INVESTMENT_START =
  '- Place orders, execute trades, change external accounts or publish outside Loupist. When my owner asks, I can save local research in World and Lens and update Watchlist, Portfolio and Chart within the linked project.'

const INVESTMENT_START = INVESTMENT_BOUNDARY_LINE

const READ_ONLY_START =
  '- Change anything (comments, labels, pull requests, posts anywhere but here) until my owner says I can. I start by reading and reporting only.'

/** SOUL.md for a bot made from a proposal: the purpose first, then how it works and its limits. */
export function proposalSoul(name: string, seed: BotProposalSeed): string {
  const template = botTemplate(seed.templateId)
  const roleSoul = loupistTemplateSoul(seed.templateId)
  const how = [
    seed.watches ? `- Watches: ${oneLine(seed.watches)}` : null,
    seed.does ? `- Does: ${oneLine(seed.does)}` : null,
    seed.reports ? `- Reports: ${oneLine(seed.reports)}` : null,
    seed.automations?.length
      ? `- Automations to set up once my owner agrees: ${seed.automations.map(oneLine).join('; ')}`
      : null,
    template ? `- Started from the ${template.name} template.` : null
  ].filter((entry): entry is string => entry !== null)
  return `${[
    `# ${name}`,
    oneLine(seed.purpose),
    ...(how.length ? [`## How I work\n\n${how.join('\n')}`] : []),
    roleSoul
      ? loupistTemplateSoulTail(roleSoul)
      : `## Never\n\n${isLoupistInvestmentTemplateId(seed.templateId) ? INVESTMENT_START : READ_ONLY_START}`
  ].join('\n\n')}\n`
}

const NL = '\\r?\\n'
const PROPOSAL_SOUL = new RegExp(
  `^# .+${NL}${NL}.+${NL}${NL}(?:## How I work${NL}${NL}(?:- (?:Watches|Does|Reports|Automations to set up once my owner agrees): .+${NL}|- Started from the .+ template\\.${NL})+${NL})?## Never${NL}${NL}(?:${escapeRegex(READ_ONLY_START)}|${escapeRegex(LEGACY_INVESTMENT_START)})$`
)

/** SOUL.md still in the shape proposalSoul wrote: no section or line added, moved or dropped since. */
export function isProposalSoul(soul: string): boolean {
  return PROPOSAL_SOUL.test(soul.trim()) || isLoupistTemplateSoul(soul)
}

// ---- The card a bot shows with `orca bot create --offer` ----

export function botCreateOfferLaunchText(launch: BotLaunch | undefined): string {
  return [launch?.model, launch?.options?.effort].filter(Boolean).join(' · ')
}

export function botCreateOfferRunText({
  agent,
  launch
}: Pick<BotProposal, 'agent' | 'launch'>): string {
  return agent
    ? [tuiAgentDisplayName(agent) ?? agent, botCreateOfferLaunchText(launch)]
        .filter(Boolean)
        .join(' · ')
    : ''
}

/** The line a client that can't draw the card shows instead. */
export function botCreateOfferText(offer: BotCreateOfferRecord, botName: string): string {
  const { name, purpose, worktrees, destination } = offer.proposal
  const takes = worktrees?.length
    ? ` It would take over ${worktrees.map((entry) => entry.name).join(', ')}.`
    : ''
  const setup = botCreateOfferRunText(offer.proposal)
  const runs = setup ? ` It would run on ${setup}.` : ''
  const action = destination
    ? ` Proposed computer: ${destination.label}. Accepting this offer requires remote bot creation support.`
    : ' Create it from New bot in Loupist.'
  return `${botName} suggests a new bot, ${name}: ${purpose}${takes}${runs}${action}`
}

/** A card that names its agent goes under its own key: older clients show the line instead. */
export function botCreateOfferBody(
  offer: BotCreateOffer,
  botName: string
): AgentJournalPlainStatusItem &
  ({ botCreateOffer: BotCreateOffer } | { botCreateOfferWithAgent: BotCreateOffer }) {
  return {
    kind: 'status',
    text: botCreateOfferText(offer, botName),
    presentation: BOT_CREATE_OFFER_PRESENTATION,
    ...(offer.proposal.agent ? { botCreateOfferWithAgent: offer } : { botCreateOffer: offer })
  }
}

/** Where the card stands: accepted (by its id, on the proposing bot's record, so a rename or an edited
 *  name never loses it), its name taken by a bot that is there now, or open. */
export function botCreateOfferState(
  offer: Pick<BotCreateOffer, 'offerId' | 'proposal'>,
  proposer: Pick<Bot, 'acceptedOffers'>,
  bots: readonly Pick<Bot, 'id' | 'name'>[]
):
  | { kind: 'open' }
  | { kind: 'created'; botId: string }
  | { kind: 'deleted' }
  | { kind: 'nameTaken' } {
  const accepted = proposer.acceptedOffers?.find((entry) => entry.offerId === offer.offerId)
  if (accepted) {
    return bots.some((bot) => bot.id === accepted.botId)
      ? { kind: 'created', botId: accepted.botId }
      : { kind: 'deleted' }
  }
  const wanted = offer.proposal.name.trim().toLowerCase()
  return bots.some((bot) => bot.name.trim().toLowerCase() === wanted)
    ? { kind: 'nameTaken' }
    : { kind: 'open' }
}

/** The proposing bot's record once the owner created a bot from one of its cards. */
export function withAcceptedOffer(
  proposer: Pick<Bot, 'acceptedOffers'>,
  offerId: string,
  botId: string
): NonNullable<Bot['acceptedOffers']> {
  // Never trimmed: it is the only record that the card was accepted, for as long as the card lasts.
  return [...(proposer.acceptedOffers ?? []), { offerId, botId }]
}
