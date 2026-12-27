import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import type { AgentJournalItemBody } from '../agent-session/journal/agent-session-journal-types'
import { isBotMascotId } from '../bot-avatar'
import { BOT_AGENTS, BotNameSchema } from '../bot-types'
import { BotLaunchSchema } from './bot-launch'
import { HANDED_WORKSPACES_MAX, HandedWorkspaceSchema } from './bot-made-for-workspaces'
import { RuntimeHostDescriptorSchema } from '../remote-runtime/host-status/runtime-host-descriptor'

const line = (max: number) => z.string().trim().min(1).max(max)

export const BOT_PURPOSE_MAX_LENGTH = 1000

/** What goes into the new bot's SOUL.md. */
export const BotProposalSeedSchema = lazyZodSchema(() =>
  z.object({
    /** One sentence: what the bot is for. SOUL.md's first paragraph, so `bot list` shows it. */
    purpose: line(BOT_PURPOSE_MAX_LENGTH),
    watches: line(300).optional(),
    does: line(500).optional(),
    /** Where and how often it reports ("Here, weekday mornings"). */
    reports: line(200).optional(),
    /** Automations it should set up once its owner agrees ("Weekdays 9:00: triage new relay issues"). */
    automations: z.array(line(200)).max(3).optional(),
    /** A built-in template's id; an id this build doesn't know shows no "From" line. */
    templateId: z.string().max(64).optional()
  })
)

export type BotProposalSeed = z.infer<typeof BotProposalSeedSchema>

export const BotOfferDestinationSchema = lazyZodSchema(() =>
  RuntimeHostDescriptorSchema.pick({ installationId: true }).extend({
    version: z.literal(1),
    label: z.string().min(1)
  })
)

export type BotOfferDestination = z.infer<typeof BotOfferDestinationSchema>

export const BotProposalSchema = lazyZodSchema(() =>
  BotProposalSeedSchema.extend({
    name: BotNameSchema,
    /** A mascot id; absent, the new bot gets a random one. */
    mascot: z.string().refine(isBotMascotId).optional(),
    /** Workspaces it is made for: its first turn offers to take them over. */
    worktrees: z.array(HandedWorkspaceSchema).max(HANDED_WORKSPACES_MAX).optional(),
    /** The agent a bot's card asks for (`--agent`); absent, the card makes it on its proposer's. */
    agent: z.enum(BOT_AGENTS).optional(),
    launch: BotLaunchSchema.optional(),
    destination: BotOfferDestinationSchema.optional()
  })
)

export type BotProposal = z.infer<typeof BotProposalSchema>

export const BOT_CREATE_OFFER_PRESENTATION = 'bot-create-offer'
export const BOT_CREATE_OFFER_DESTINATION_FRAME_KIND = 'bot-create-offer:destination.v1'

export const BotCreateOfferSchema = lazyZodSchema(() =>
  z.object({
    /** The bot that proposed it. */
    botId: z.string().min(1),
    /** This card's own id: creating from it, directly or through Edit, records the new bot against it. */
    offerId: z.string().min(1),
    proposal: BotProposalSchema,
    offeredAt: z.number()
  })
)

export type BotCreateOfferRecord = z.infer<typeof BotCreateOfferSchema>
export type BotCreateOffer = Omit<BotCreateOfferRecord, 'proposal'> & {
  proposal: Omit<BotProposal, 'destination'>
}

/** The offer on a journal item, or null when it carries none or one this build can't read. */
export function botCreateOfferOf(body: AgentJournalItemBody): BotCreateOffer | null {
  const offer =
    'botCreateOffer' in body
      ? BotCreateOfferSchema.safeParse(body.botCreateOffer)
      : 'botCreateOfferWithAgent' in body
        ? BotCreateOfferSchema.safeParse(body.botCreateOfferWithAgent)
        : null
  return offer?.success && !offer.data.proposal.destination ? offer.data : null
}
