import { BotFailureError } from '../bot-failure-copy'
import type { Bot } from '../../bot-types'
import type { BotGroup } from '../bot-group'
import { botTemplate, type BotTemplate } from '../bot-templates'
import { privateInvestmentBot } from '../../loupist/private-bot'

export const LOUPIST_STARTER_DESKS = [
  {
    id: 'equity',
    name: 'Core Equity Desk',
    line: 'Check results, challenge a thesis and prepare for the open.',
    templateIds: ['fundamental-analyst', 'devils-advocate', 'morning-brief']
  },
  {
    id: 'active',
    name: 'Active Trader & Quant Desk',
    line: 'Find a signal and test it against past prices.',
    templateIds: ['technical-analyst', 'opportunity-scout', 'quant-lab']
  },
  {
    id: 'digital',
    name: 'Crypto 24/7 Desk',
    line: 'Compare exchanges, liquidity and exposure.',
    templateIds: ['crypto-analyst', 'macro-strategist', 'risk-manager']
  },
  {
    id: 'committee',
    name: 'Full Investment Committee',
    line: 'Review positions, risks and upcoming milestones.',
    templateIds: ['portfolio-manager', 'risk-manager', 'devils-advocate', 'company-tracker']
  }
] as const
export type StarterDesk = (typeof LOUPIST_STARTER_DESKS)[number]

export async function ensureStarterDesk(
  desk: StarterDesk,
  projectId: string,
  host: {
    list: () => Promise<Bot[]>
    groups: () => Promise<BotGroup[]>
    create: (template: BotTemplate, taken: string[]) => Promise<Bot>
    room: (botIds: string[], taken: string[]) => Promise<BotGroup>
  }
) {
  const bots = await host.list()
  const ids: string[] = []
  const groups = await host.groups()
  const taken = [...bots, ...groups].map((b) => b.name)
  for (const id of desk.templateIds) {
    const saved = bots.find(
      (b) => b.projectId === projectId && b.templateId === id && privateInvestmentBot(b)
    )
    const member = saved ?? (await host.create(botTemplate(id)!, taken))
    if (
      member.projectId !== projectId ||
      member.templateId !== id ||
      !privateInvestmentBot(member)
    ) {
      throw new BotFailureError('groupBotUnavailable')
    }
    ids.push(member.id)
    taken.push(member.name)
  }
  return (
    groups.find(
      (group) =>
        !group.remoteMembers?.length &&
        group.members.length === ids.length &&
        ids.every((id) => group.members.some((m) => m.botId === id))
    ) ?? host.room(ids, taken)
  )
}
