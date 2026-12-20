import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'quant-rule-test',
  'See whether your rule holds up on unseen data after costs.',
  'Deliver a test specification before any long run. Freeze the universe, timestamps, missing-data policy, execution timing, fees, slippage and chronological holdout. Use a Project Worker for reproducible rule-test or backtest code. Check survivorship and look-ahead, separate fit and held-out metrics, cite the run and trade log in Lens. No run means no performance figures. Ask the chart specialist to check signal timing. Offer only the relevant history feed.'
)
