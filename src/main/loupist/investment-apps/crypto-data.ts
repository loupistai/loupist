import { z } from 'zod'
import type { Context } from './types'
import { tool, type AdapterTool } from './adapter-tool'

export function cryptoDataTools(ctx: Context): AdapterTool[] {
  const protocolSlug = z.strictObject({
    protocol: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9-]{1,80}$/)
  })
  const pair = z.strictObject({
    symbol: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9]{3,24}$/)
  })
  switch (ctx.id) {
    case 'defillama-public':
      return [
        tool(
          'protocol_tvl',
          'Latest total value locked in USD by protocol slug. No observation timestamp supplied.',
          protocolSlug,
          async ({ protocol }) => {
            const usd = z
              .number()
              .nonnegative()
              .parse(await ctx.request(`https://api.llama.fi/tvl/${protocol}`))
            return { protocol, usd, retrievedAt: new Date().toISOString() }
          }
        ),
        tool(
          'protocol_fees',
          'Protocol fees in USD for the last 24 hours and 7 days when available. Retrieval time only.',
          protocolSlug,
          async ({ protocol }) => {
            const fees = z
              .object({
                slug: z.literal(protocol),
                total24h: z.number().nullish(),
                total7d: z.number().nullish()
              })
              .parse(
                await ctx.request(
                  `https://api.llama.fi/summary/fees/${protocol}?dataType=dailyFees`
                )
              )
            return { ...fees, retrievedAt: new Date().toISOString() }
          }
        )
      ]
    case 'binance-public':
      return [
        tool(
          'spot_ticker',
          'Rolling 24-hour spot ticker for one Binance pair, e.g. BTCUSDT. Times in milliseconds.',
          pair,
          async ({ symbol }) =>
            z
              .object({
                symbol: z.literal(symbol),
                priceChange: z.string(),
                priceChangePercent: z.string(),
                lastPrice: z.string(),
                openPrice: z.string(),
                highPrice: z.string(),
                lowPrice: z.string(),
                volume: z.string(),
                openTime: z.number(),
                closeTime: z.number()
              })
              .parse(
                await ctx.request(
                  `https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${symbol}`
                )
              )
        ),
        tool(
          'perpetual_funding',
          'USDⓈ-M perpetual mark, index and last funding rate (decimal) by pair, e.g. BTCUSDT. Times in milliseconds.',
          pair,
          async ({ symbol }) =>
            z
              .object({
                symbol: z.literal(symbol),
                markPrice: z.string(),
                indexPrice: z.string(),
                lastFundingRate: z.string(),
                nextFundingTime: z.number().positive(),
                time: z.number()
              })
              .parse(
                await ctx.request(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`)
              )
        )
      ]
    default:
      throw new Error('Unknown crypto source.')
  }
}
