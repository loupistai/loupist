import { dialog } from 'electron'
import { mainWindow } from '../../window/app-window-registry'
import { translateMain } from '../../i18n/main-i18n'
import { onRestartCheck } from '../updates/drain'
import type { Review } from './orders'

let pending = false
onRestartCheck(() => pending)

export async function confirm(review: Review, signal: AbortSignal) {
  if (process.env.ORCA_BACKGROUND_LAUNCH === '1' || pending) {
    return false
  }
  const window = mainWindow()
  if (
    !window ||
    window.isDestroyed() ||
    !window.isVisible() ||
    window.isMinimized() ||
    !window.isFocused()
  ) {
    return false
  }
  const { order, broker, account, notional } = review
  const detail = translateMain(
    'investment.apps.order.details',
    '{{broker}} · {{account}}\n{{side}} {{quantity}} × {{symbol}}\nLimit price {{price}}\nEstimated total {{notional}}',
    {
      broker,
      account,
      notional,
      quantity: order.quantity,
      symbol: order.symbol,
      price: `${order.price} KRW`,
      side:
        order.side === 'buy'
          ? translateMain('investment.apps.order.buy', 'Buy')
          : translateMain('investment.apps.order.sell', 'Sell')
    }
  )
  signal.throwIfAborted()
  pending = true
  try {
    const answer = await dialog.showMessageBox(window, {
      type: 'warning',
      message: translateMain('investment.apps.order.title', 'Confirm live order'),
      detail,
      buttons: [
        translateMain('investment.apps.order.cancel', 'Cancel'),
        translateMain('investment.apps.order.confirm', 'Place order')
      ],
      cancelId: 0,
      defaultId: 0,
      noLink: true,
      signal
    })
    return answer.response === 1 && !window.isDestroyed() && mainWindow() === window
  } finally {
    pending = false
  }
}
