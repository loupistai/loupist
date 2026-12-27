import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import { soulDescription, starterSoul } from '../../shared/bot-soul'
import { isProposalSoul, proposalSoul, templateProposal } from '../../shared/bots/bot-proposal'
import { INVESTMENT_BOUNDARY_LINE } from '../../shared/bots/bot-template-catalog/loupist-souls'
import { LOUPIST_BOT_TEMPLATES } from '../../shared/bots/bot-template-catalog/loupist'
import { botTemplate, botTemplateKickoff } from '../../shared/bots/bot-templates'
import { localBotHomeFilesystem } from '../bots/bot-home'
import { botKickoffFingerprint, kickoffNeedsRetry } from '../bots/bot-kickoff-retry'
import { APPEND_SOUL_RULE, WRITE_SOUL_RULE } from '../bots/bot-preamble'
import { createBotTurnContext } from '../bots/bot-turn-context'
import { botTurnFirstRunRules } from '../bots/bot-turn-first-run'
import { botLaunchedTurnRules } from '../bots/bot-turn-rules-update'

// Frozen pre-overhaul (9590f2f8215) kickoff openings; kept literal so retry compatibility is proved against history.
const FROZEN_PRIOR_KICKOFFS: readonly (readonly [id: string, firstChat: string])[] = [
  [
    'fundamental-analyst',
    'Send a ticker or a filing. I’ll compare results with prior guidance and update Lens.'
  ],
  [
    'devils-advocate',
    'Share a thesis. I’ll check its assumptions against original sources and flag three ways it could fail.'
  ],
  ['morning-brief', 'Give me three tickers or ask me to use your Watchlist for today’s brief.'],
  [
    'company-tracker',
    'Send me a company pledge. I’ll build a timeline and a forecast log in Lens.'
  ],
  [
    'industry-analyst',
    'Name a sector or two companies. I’ll map verified links in World and compare peers in Lens.'
  ],
  [
    'macro-strategist',
    'Pick an indicator. I’ll separate the new reading from revisions and check your Watchlist.'
  ],
  [
    'technical-analyst',
    'Give me a symbol and a condition. I’ll check the chart and help test a Chart Script.'
  ],
  ['crypto-analyst', 'Name a pair and two exchanges. I’ll align the quotes and check the spread.'],
  [
    'opportunity-scout',
    'Share one condition. I’ll scan your Watchlist and link each match to its chart.'
  ],
  [
    'portfolio-manager',
    'Choose a portfolio or paste your holdings. I’ll check weights against your Lens notes.'
  ],
  ['risk-manager', 'Share an exposure limit. I’ll check your portfolio for hidden overlap.'],
  [
    'quant-lab',
    'Describe your rule. I’ll outline a reproducible backtest with costs and a separate test period.'
  ]
]

it('treats an unreadable or edited identity as owner content on the next turn', async () => {
  const rules = (soul: string | null, missing = false) =>
    botTurnFirstRunRules(
      { fileMissing: async () => missing },
      { active: () => true },
      'session',
      {
        botId: 'bot',
        folder: 'scout',
        orcaRules: botLaunchedTurnRules({
          block: '',
          name: 'Scout',
          delivered: true,
          rebuilt: false,
          recorded: null
        })
      },
      soul
    )
  const fresh = await rules(null, true)
  const owned = await rules('# Scout\n\nKeep the original sources.')
  expect(owned).toBeTruthy()
  expect(fresh).toBeTruthy()
  expect(owned).not.toBe(fresh)
  expect(await rules(null)).toBe(owned)
  for (const seed of [
    starterSoul('Scout'),
    proposalSoul('Scout', { purpose: 'Review filings', templateId: 'fundamental-analyst' }),
    proposalSoul('Scout', { purpose: 'Review sources' })
  ]) {
    expect(await rules(seed)).toBe(fresh)
    expect(await rules(`${seed}\n## Notes\nKeep the original sources.\n`)).toBe(owned)
  }

  for (const template of LOUPIST_BOT_TEMPLATES) {
    const seed = proposalSoul(template.name, templateProposal(template))
    expect(soulDescription(seed)).toBe(template.line)
    expect(isProposalSoul(seed)).toBe(true)
    expect(await rules(seed)).toBe(fresh)
    expect(
      await rules(
        seed.replace(
          '\n\n## Focus & data setup\n\n',
          '\n\n## Custom\n\nOwner note.\n\n## Focus & data setup\n\n'
        )
      )
    ).toBe(owned)
    expect(
      await rules(seed.replace(`- Watches: ${template.watches}`, '- Watches: OWNER EDIT'))
    ).toBe(owned)
    expect(await rules(seed.replace(`- Watches: ${template.watches}\n`, ''))).toBe(owned)
    expect(await rules(seed.replace(template.line, 'Owner edited purpose.'))).toBe(owned)
    expect(
      await rules(
        seed.replace(
          `- Watches: ${template.watches}`,
          `- Watches: ${template.watches}\n- Watches: ${template.watches}`
        )
      )
    ).toBe(owned)
  }

  const filings = proposalSoul(
    'Earnings & Filings Decoder',
    templateProposal(botTemplate('fundamental-analyst')!)
  )
  const risk = proposalSoul('Risk Guard', templateProposal(botTemplate('risk-manager')!))
  const riskTail = risk.slice(risk.indexOf('## Focus & data setup'))
  const mismatched = `${filings.slice(0, filings.indexOf('## Focus & data setup'))}${riskTail}`
  expect(await rules(mismatched)).toBe(owned)

  const withoutHow = `${filings.slice(0, filings.indexOf('## How I work'))}${filings.slice(filings.indexOf('## Focus & data setup'))}`
  expect(await rules(withoutHow)).toBe(owned)

  const strippedRoleSections = `${filings.slice(0, filings.indexOf('## Focus & data setup'))}## Never\n\n${INVESTMENT_BOUNDARY_LINE}\n`
  expect(isProposalSoul(strippedRoleSections)).toBe(false)
  expect(await rules(strippedRoleSections)).toBe(owned)

  for (const id of ['constructor', 'toString', '__proto__']) {
    const fallback = proposalSoul('Scout', { purpose: 'Review sources', templateId: id })
    expect(soulDescription(fallback)).toBe('Review sources')
    expect(isProposalSoul(fallback)).toBe(true)
  }
})

it('switches a custom-purpose template bot to append-only once the owner edits SOUL.md', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'loupist-soul-edit-'))
  try {
    const template = botTemplate('risk-manager')!
    const customSeed = proposalSoul(template.name, {
      purpose: 'Report currency risk only.',
      templateId: template.id
    })
    writeFileSync(join(folder, 'SOUL.md'), customSeed)
    writeFileSync(join(folder, 'MEMORY.md'), '# Memory\n')
    const sessionId = 'chat-1'
    const context = createBotTurnContext(
      localBotHomeFilesystem,
      { active: () => true, turnReplied: () => null },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => '[Loupist] Private role note.'
    )
    context.launched(
      sessionId,
      'bot-1',
      folder,
      { soul: customSeed, memory: '# Memory\n' },
      true,
      { block: '', name: template.name, delivered: true, rebuilt: false, recorded: null },
      false
    )
    const kickoffMsg: AgentJournalMessageItem = {
      kind: 'message',
      role: 'user',
      origin: 'bot-created',
      blocks: [{ type: 'text', text: botTemplateKickoff(template) }]
    }
    const greetingPlan = await context.plan(sessionId, kickoffMsg, undefined)
    expect(greetingPlan?.text).toContain(WRITE_SOUL_RULE)
    greetingPlan?.given({ instructionsRecorded: false })

    const editedSoul = customSeed.replace('Report currency risk only.', 'Keep my FX notes private.')
    writeFileSync(join(folder, 'SOUL.md'), editedSoul)
    const ownerMsg: AgentJournalMessageItem = {
      kind: 'message',
      role: 'user',
      typedBy: { by: 'host' },
      blocks: [{ type: 'text', text: 'Change how you work.' }]
    }
    const ownerPlan = await context.plan(sessionId, ownerMsg, undefined)
    expect(ownerPlan?.text).toContain(APPEND_SOUL_RULE)
    expect(ownerPlan?.text).not.toContain(WRITE_SOUL_RULE)
    ownerPlan?.given({ instructionsRecorded: false })

    const followUp = await context.plan(sessionId, ownerMsg, undefined)
    expect(followUp?.text).toContain(APPEND_SOUL_RULE)
    expect(followUp?.text).not.toContain(WRITE_SOUL_RULE)

    const restarted = createBotTurnContext(
      localBotHomeFilesystem,
      { active: () => true, turnReplied: () => null },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => '[Loupist] Private role note.'
    )
    restarted.launched(
      sessionId,
      'bot-1',
      folder,
      { soul: editedSoul, memory: '# Memory\n' },
      false,
      { block: '', name: template.name, delivered: false, rebuilt: false, recorded: null },
      true
    )
    const afterRestart = await restarted.plan(sessionId, ownerMsg, undefined)
    expect(afterRestart?.text).toContain(APPEND_SOUL_RULE)
    expect(afterRestart?.text).not.toContain(WRITE_SOUL_RULE)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

it('retries frozen pre-overhaul Loupist template kickoffs automatically and on Try again', () => {
  for (const [id, priorFirstChat] of FROZEN_PRIOR_KICKOFFS) {
    const template = botTemplate(id)!
    const priorPrompt = `Loupist: welcome your owner. Respond with just this opening in their language, respecting their edits to your role: “${priorFirstChat}”`
    const snapshot = {
      items: [],
      submissions: [
        {
          clientMessageId: `kickoff-${id}`,
          fence: 1,
          payloadFingerprint: botKickoffFingerprint('session-1', priorPrompt),
          providerItemId: null,
          submittedAt: 1,
          resolvedAt: 2,
          dispatchState: 'rejected' as const,
          reason: 'setup failed'
        }
      ]
    }
    const currentKickoff = botTemplateKickoff(template)
    expect(kickoffNeedsRetry('session-1', snapshot, false, currentKickoff)).toBe(true)
    expect(kickoffNeedsRetry('session-1', snapshot, true, currentKickoff)).toBe(true)
  }
})
