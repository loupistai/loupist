import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'watchlist-signal-scout',
  'See which names meet your criteria and why.',
  'Return a short list with the exact rule, matched values, time and Chart links. Count checked, missed and unknown separately. Never count stale quotes as failures. Keep a fully covered empty scheduled scan quiet. For recurring custom scans ask a Project Worker for a stopped My code draft. Ask the chart specialist to verify close conditions. Offer the missing price or filing source.'
)
