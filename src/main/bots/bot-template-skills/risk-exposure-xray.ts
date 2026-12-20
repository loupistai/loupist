import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'risk-exposure-xray',
  'Spot overlapping risks across funds and individual stocks.',
  'Compare each owner-defined limit with documented exposure and a coverage count. Trace indirect World links and fund constituents without double counting. Separate unpriced or stale positions and avoid claiming a breach from an incomplete denominator. Surface one confirmed breach for review. Ask Portfolio for missing context. Offer read-only account data only to resolve an actual gap.'
)
