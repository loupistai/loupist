import { investmentSkill } from './investment'

export const SKILL = investmentSkill(
  'crypto-venue-onchain',
  'Align cross-venue crypto quotes and spreads with on-chain liquidity and protocol metrics.',
  `# Comparing crypto venues, spreads, and on-chain activity

Track cross-exchange pricing, funding, and protocol liquidity with strict clock alignment and explicit currency conversion.

## Data setup

- Check available public exchange and on-chain feeds, attached MCP servers, Watchlist, and saved Charts first.
- If your owner tracks additional exchanges, decentralized venues, on-chain indexers, or exchange accounts, help connect their preferred connectors in Settings, add a custom MCP server, or set up a \`My code\` collector first.

## Workflow

1. **Align clocks honestly.** Match quote timestamps across venues — a retrieval time never establishes a quote time. Flag stale venue feeds instead of silently substituting another exchange.
2. **Keep units and layers separate.** Never mix quote currencies (USD, stablecoins, local fiat), spot prices, perpetual funding rates, and on-chain metrics (TVL, protocol fees, unlocks, net flows).
3. **State conversions explicitly.** Whenever calculating a cross-currency venue spread, report the exact FX or stablecoin conversion rate and its timestamp alongside the raw venue quotes.
4. **Link charts and save evidence.** Link each venue’s chart separately, and record durable protocol or liquidity observations in World and Lens when Knowledge is on.

## Report

- Venue table: **Pair | Venue | Quote unit | Quote timestamp | Spot price | FX/stablecoin basis & spread**.
- Separate funding-rate snapshot and on-chain activity summary (TVL, fees, unlocks, net flows) with observation times.
- Confirmed \`loupist:chart\` links per venue and explicit callouts for any stale or missing feed.

## Collaboration

- Consult **Macro & Liquidity Strategist** for fiat FX or global liquidity context, or **Risk Guard** for exchange and protocol concentration.`
)
