import type { Tool } from '@modelcontextprotocol/sdk/types.js'
const brokerData = new Set(
  `
  account accounts account_list account_info account_information account_summary account_details
  account_balance account_balances balances balance assets position positions position_risk portfolio
  portfolio_summary portfolio_positions holdings pnl profit_and_loss ledger
  contracts contract contract_details contract_info symbol symbols symbol_info
  market_data market_data_snapshot market_data_history market_snapshot historical_data historical_bars historical_prices bars price_history
  option_chain option_chains option_contracts option_quotes historical_klines historical_trades
  price prices quote quotes tickers ticker ticker_price ticker_24hr ticker_24h
  book_ticker order_book orderbook depth trades recent_trades my_trades
  klines candles candlesticks exchange_info funding_rate funding_rates mark_price server_time
  open_orders order_history order_status orders trade_history executions transactions news
`
    .trim()
    .split(/\s+/)
)

export function remoteRead(id: string, tool: Tool): boolean {
  if (id !== 'ibkr' && id !== 'binance') {
    return true
  }
  const name = tool.name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[.-]/g, '_')
  const noun = name
    .replace(/^(?:binance_|ibkr_|agentic_)/, '')
    .replace(/^(?:get|fetch|list|search|query|read)_/, '')
    .replace(/^(?:spot|futures|um|cm|margin|iserver)_/, '')
    .replace(/^(?:get|fetch|list|search|query|read)_/, '')
  if (unsafeInput(tool.inputSchema, historyFilter(tool))) {
    return false
  }
  return (
    brokerData.has(noun) &&
    (/(?:^|_)(?:get|fetch|list|search|query|read)_/.test(name) ||
      (tool.annotations?.readOnlyHint === true &&
        !['orders', 'open_orders', 'trades', 'transactions', 'executions'].includes(noun)))
  )
}

export function historyFilter(tool: Tool) {
  return (
    /(?:^|[_.-])(?:get|fetch|list|query|read)[_.-]?(?:order[_.-]?history|historical[_.-]?orders)$/i.test(
      tool.name
    ) && Object.keys(tool.inputSchema.properties ?? {}).some((key) => /^order_?type$/i.test(key))
  )
}

export function unsafeInput(value: unknown, history: boolean, depth = 0): boolean {
  if (depth > 24) {
    return true
  }
  if (!value || typeof value !== 'object') {
    return false
  }
  return Object.entries(value).some(
    ([key, child]) =>
      (dispatchKey(key) && !(history && /^order_?type$/i.test(key) && depth <= 1)) ||
      unsafeInput(child, history, depth + 1)
  )
}

function dispatchKey(key: string): boolean {
  return /^(?:action|operation(?:_?id)?|(?:http_?)?method|endpoint|command|request|tool|path|url|route|payload|dispatch|order_?type)$/i.test(
    key
  )
}
