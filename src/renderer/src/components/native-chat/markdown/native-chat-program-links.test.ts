import { expect, it } from 'vitest'
import { linkedAutomationIds, linkedProgramIds } from './native-chat-program-links'

it('only offers a program once for an actionable link in assistant prose', () => {
  expect(
    linkedProgramIds(
      [
        '[Review][draft] and [again][draft] or [other](loupist:programs/42700445-caeb-40a9-b22e-f2b3b71750c0)',
        '',
        '> [draft]: loupist:programs/5de9cdec-c5d3-43ff-bc09-b84fdaee9359',
        '',
        '[draft]: loupist:programs/43a71d20-6bab-458c-b51d-02f45ff5f11b',
        '',
        '> [Quoted](loupist:programs/43a71d20-6bab-458c-b51d-02f45ff5f11b)',
        '',
        '`[Example](loupist:programs/43a71d20-6bab-458c-b51d-02f45ff5f11b)`',
        '',
        '[Invalid](loupist:programs/43a71d20-6bab-458c-b51d-02f45ff5f11b/start)'
      ].join('\n')
    )
  ).toEqual(['5de9cdec-c5d3-43ff-bc09-b84fdaee9359', '42700445-caeb-40a9-b22e-f2b3b71750c0'])
})

it('only offers an automation once for an actionable link in assistant prose', () => {
  expect(
    linkedAutomationIds(
      [
        '[Morning brief](loupist:automations/morning-brief) and [again](loupist:automations/morning-brief)',
        '',
        '[List](loupist:automations)',
        '',
        '> [Quoted](loupist:automations/quoted-id)',
        '',
        '`[Example](loupist:automations/code-id)`',
        '',
        '[Invalid](loupist:automations/morning-brief/run)',
        '',
        '[Evening](loupist:automations/evening_1)'
      ].join('\n')
    )
  ).toEqual(['morning-brief', 'evening_1'])
})
