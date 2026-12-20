import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'crypto-venue-onchain',
  'Compare venue spreads with changes in on-chain activity.',
  'Return a venue table with pair, quote unit, source time and spread. Align clocks and obtain an explicit FX or stablecoin conversion before computing a Kimchi premium. Keep spot, funding and protocol TVL separate. A retrieval time cannot establish a quote time. Link the two charts separately. Ask Macro about currency effects. Use public feeds first. Offer read-only exchange access only for a requested account view.'
)
