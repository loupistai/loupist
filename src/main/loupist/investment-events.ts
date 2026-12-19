import type { PortfolioReceipt } from '../../shared/loupist/portfolio'
import { hasBotEvent, publishBotEvent } from './bot-events'
import { key } from './contract'
import type { PublicWorldCommit } from './world/lifetime'

export function investmentEvents(workspace: string, current: () => boolean) {
  const source = { workspace, current }
  return {
    watchlist(id: string, ticker?: string) {
      if (current() && hasBotEvent(workspace, 'watchlist')) {
        publishBotEvent({
          ...source,
          kind: 'watchlist',
          target: '*',
          id,
          at: Date.now(),
          detail: ticker && /^[A-Z0-9][A-Z0-9.-]{0,23}$/.test(ticker) ? ticker : undefined
        })
      }
    },
    portfolio(receipt: PortfolioReceipt, at?: number) {
      if (
        at !== undefined &&
        receipt.status === 'committed' &&
        current() &&
        hasBotEvent(workspace, 'portfolio')
      ) {
        publishBotEvent({
          ...source,
          kind: 'portfolio',
          target: receipt.objectRef,
          id: key('portfolio.position', receipt.objectRef, receipt.revision),
          at
        })
      }
    },
    world(cause?: PublicWorldCommit) {
      if (cause && current() && hasBotEvent(workspace, 'world')) {
        publishBotEvent({ ...source, kind: 'world', target: '*', ...cause })
      }
    },
    lens(triggers: { id: string; createdAt: string }[], cause: PublicWorldCommit) {
      if (triggers.length && current() && hasBotEvent(workspace, 'lens')) {
        for (const { id: target, createdAt } of triggers) {
          publishBotEvent({
            ...source,
            kind: 'lens',
            target,
            sourceCreatedAt: createdAt,
            at: cause.at,
            id: key('lens.trigger', cause.id, target)
          })
        }
      }
    }
  }
}
