// Create from a built-in template: the bot is made from the owner's reviewed seed (SOUL.md), then gets the
// template's package from this host's own catalog: the skills the owner kept, schedules turned off, and
// a setup note offering its event automations and connectors in its first chat.
import { templateAttachments } from '../../shared/bots/bot-template-connectors'
import { INVESTMENT_APPS } from '../../shared/loupist/investment-apps'
import { InvalidArgumentError } from '../runtime/rpc/rpc-argument-errors'
import { listMcpServers } from '../mcp-servers/mcp-host-list'
import type { Bot } from '../../shared/bot-types'
import { BOT_OWN_SKILLS_FOLDER } from '../../shared/bots/bot-package'
import { botTemplate, type BotTemplate } from '../../shared/bots/bot-templates'
import type { BotCreateParams } from '../../shared/rpc-contract/bots-params'
import type { BotController, BotOrigin } from './bot-controller'
import {
  applyBotPackage,
  type BotPackageApply,
  type BotPackageApplyDeps
} from './sharing/bot-package-apply'
import { BOT_TEMPLATE_SKILL_TEXT } from './bot-template-skill-text'

export type BotTemplateCreateParams = BotCreateParams & {
  fromTemplate: NonNullable<BotCreateParams['fromTemplate']>
}

type TemplateDeps = BotPackageApplyDeps & {
  addTemplateSource?: (
    bot: Bot,
    source: ReturnType<typeof templateAttachments>[number]
  ) => Promise<void>
}

export type BotTemplateCreateDeps = TemplateDeps & {
  bots: Pick<BotController, 'create' | 'delete'>
}

export function templatePackage(
  template: BotTemplate,
  keptSkills: readonly string[]
): BotPackageApply {
  const kept = new Set(keptSkills)
  return {
    files: template.skills
      .filter((skill) => kept.has(skill))
      .map((skill) => ({
        to: `${BOT_OWN_SKILLS_FOLDER}/${skill}/SKILL.md`,
        text: BOT_TEMPLATE_SKILL_TEXT[skill]
      })),
    tools: [],
    schedules: template.schedules.map((schedule) => ({
      name: `${template.name}: ${schedule.what}`,
      prompt: schedule.prompt,
      rrule: schedule.rrule
    })),
    setup: {
      template: template.name,
      firstSteps: template.firstChat,
      connectors: [...template.connectors],
      ...(template.connectorSlots?.length ? { dataSlots: [...template.connectorSlots] } : {}),
      toolsToSignIn: [],
      schedulesOff: template.schedules.map((schedule) => `${template.name}: ${schedule.what}`),
      eventsSuggested: template.events.map(({ name, source, event, prompt }) => ({
        name,
        source,
        event,
        prompt
      })),
      ...(template.needsSetup ? { sharerNote: template.needsSetup } : {})
    }
  }
}

/** How a template makes a bot: its create params and origin, then its package once the bot exists. A
 *  template this host doesn't have (a newer client's catalog) makes the bot from its seed alone. */
export function botTemplateCreation(
  deps: TemplateDeps,
  input: BotTemplateCreateParams
): { params: BotCreateParams; origin?: BotOrigin; finish: (bot: Bot) => Promise<Bot> } {
  const { fromTemplate, ...params } = input
  const template = botTemplate(fromTemplate.id)
  const ids = fromTemplate.connectorIds
  if (ids?.length && (!template?.connectorSlots || !deps.addTemplateSource)) {
    throw new InvalidArgumentError(
      'This host cannot add the selected connections. Review the data sources.'
    )
  }
  if (!template) {
    return { params, finish: async (bot) => bot }
  }
  const agent = params.agent ?? 'claude'
  return {
    params: { ...params, agent },
    origin: { templateId: template.id },
    finish: (bot) =>
      applyBotPackage(deps, bot, templatePackage(template, fromTemplate.skills), async (made) => {
        if (template.connectorSlots && deps.addTemplateSource && ids?.length !== 0) {
          const sources = templateAttachments(template, await listMcpServers(), ids)
          const missing = ids?.find((id) => !sources.some((source) => source.id === id))
          if (missing) {
            const name = INVESTMENT_APPS.find((app) => app.id === missing)?.name
            throw new InvalidArgumentError(
              `The selected connection${name ? ` for ${name}` : ''} is unavailable. Review the data sources and try again.`
            )
          }
          for (const source of sources) {
            await deps.addTemplateSource(made, source)
          }
        }
        return made
      })
  }
}

export async function createBotFromTemplate(
  deps: BotTemplateCreateDeps,
  input: BotTemplateCreateParams
): Promise<Bot> {
  const made = botTemplateCreation(deps, input)
  return made.finish(await deps.bots.create(made.params, made.origin))
}
