import type { BotTemplateSchedule } from '../bot-templates'

export const premarketBrief: BotTemplateSchedule = {
  id: 'premarket-brief',
  when: 'Weekdays at 7:30 AM',
  what: 'Personalized 60-second market brief',
  rrule: '30 7 * * 1-5',
  prompt:
    "Read my owner's brief preferences in MEMORY.md, plus their linked Watchlist, Portfolio, and active research pages when Knowledge is on. Check overnight moves, filings, FX/rates, and today's scheduled catalysts strictly for those exposures. Deliver a scannable 5-bullet brief with clickable loupist: links and exact observation times. Flag missing quotes cleanly. Skip names with no material change."
}

export const macroBrief: BotTemplateSchedule = {
  id: 'macro-brief',
  when: 'Mondays at 8 AM',
  what: 'Macro releases, revisions, and watchlist impact',
  rrule: '0 8 * * 1',
  prompt:
    "Use the macro series and publishers saved in MEMORY.md. Check fresh official releases or connected macro feeds (comparing against prior vintages when Knowledge is on). Separate new readings from prior-period revisions, cite publishers and reference periods, and note any direct exposure across my owner's linked Watchlist or Portfolio. Skip unchanged series and flag coverage gaps."
}

export const pairUpdate: BotTemplateSchedule = {
  id: 'pair-update',
  when: 'Every day at 9 AM',
  what: '24/7 venue, spread, and on-chain brief',
  rrule: '0 9 * * *',
  prompt:
    'Read the pairs, venues, spread thresholds, and protocols saved in MEMORY.md. Check latest timestamped bars, venue spreads, and available on-chain metrics (TVL, fees, unlocks) plus funding rates separately. Keep quote currencies and venues strictly separate, link matching charts, flag stale feeds instead of substituting venues, and highlight only meaningful changes.'
}

export const watchlistScan: BotTemplateSchedule = {
  id: 'watchlist-scan',
  when: 'Weekdays at 9 AM',
  what: 'Watchlist opportunity scan',
  rrule: '0 9 * * 1-5',
  prompt:
    'Read the current Watchlist, linked charts, screening criteria saved in MEMORY.md, and active rules when Knowledge is on. Check every covered symbol with timestamps. Report only verified matches with clickable loupist:chart links and exact qualifying figures. List any symbols with stale or missing quotes separately. Stay quiet (NO_REPLY) if all covered symbols were checked and none matched.'
}

export const portfolioReview: BotTemplateSchedule = {
  id: 'portfolio-review',
  when: 'Fridays at 4 PM',
  what: 'Weekly holdings, weight drift, and open decisions',
  rrule: '0 16 * * 5',
  prompt:
    'Review the portfolio book(s) saved in MEMORY.md. Label live vs paper, separate totals strictly by currency and unit, and flag any missing valuations cleanly. Cross-check top holdings against open items (and existing research pages when Knowledge is on) to highlight weight drift or unresolved questions. Keep automated reviews strictly read-only and holdings private.'
}
