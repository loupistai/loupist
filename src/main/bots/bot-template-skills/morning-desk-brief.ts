import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'morning-desk-brief',
  'Start the day with a one-minute brief on your holdings.',
  'Return a one-minute brief of up to five changes tied to named exposures. Separate overnight facts from today’s dated calendar, include the exchange time zone and link the relevant Chart or Lens thesis. Flag missing coverage. If no list is available, work from supplied names. Ask the macro specialist about revisions. Offer a quote source for the venues actually used. Confirm time zone before enabling the paused schedule.'
)
