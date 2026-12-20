import { expect, it } from 'vitest'
import { starterSoul } from '../../shared/bot-soul'
import { proposalSoul } from '../../shared/bots/bot-proposal'
import { botTurnFirstRunRules } from './bot-turn-first-run'

it('treats an unreadable or edited identity as owner content on the next turn', async () => {
  const rules = (soul: string | null, missing = false) =>
    botTurnFirstRunRules(
      { fileMissing: async () => missing },
      { active: () => true },
      'session',
      { botId: 'bot', folder: 'scout' },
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
})
