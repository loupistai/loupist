import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnProcess } from '@orca/process-host'
import { forceTerminateProcessTree } from '@orca/process-host/process-tree-termination'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { prepareLinuxFdClosingLaunch } from '../../daemon/launch/daemon-fd-closing-exec'
import { ChildStdioMcpTransport } from '../../mcp-servers/shared-process/child-stdio-mcp-transport'
import { prepareMcpCommandLaunch } from '../../mcp-servers/shared-process/shared-mcp-processes'

const ccxtReads = new Set([
  'list_exchanges',
  'describe_exchange',
  'describe_method',
  'search_markets',
  'get_tickers',
  'get_orderbook',
  'get_ohlcv',
  'get_trades',
  'search_events',
  'fetch_ohlcv',
  'fetch_ticker',
  'fetch_tickers',
  'get_historical_bars',
  'get_option_chain',
  'fetch_option_chain',
  'get_order_history',
  'fetch_order_book',
  'fetch_trades'
])

const alpacaReads = new Set([
  'get_account_info',
  'get_account_config',
  'get_portfolio_history',
  'get_account_activities',
  'get_account_activities_by_type',
  'get_all_assets',
  'get_asset',
  'get_option_contracts',
  'get_option_chain',
  'get_option_bars',
  'get_option_quotes',
  'get_option_trades',
  'get_option_snapshot',
  'get_historical_bars',
  'get_order_history',
  'get_orders',
  'get_option_contract',
  'get_calendar',
  'get_clock',
  'get_stock_bars',
  'get_stock_quotes',
  'get_stock_trades',
  'get_stock_latest_bar',
  'get_stock_latest_quote',
  'get_stock_latest_trade',
  'get_stock_snapshot',
  'get_most_active_stocks',
  'get_market_movers',
  'get_crypto_bars',
  'get_crypto_quotes',
  'get_crypto_trades',
  'get_crypto_latest_bar',
  'get_crypto_latest_quote',
  'get_crypto_latest_trade',
  'get_crypto_snapshot',
  'get_crypto_latest_orderbook',
  'get_news'
])

type LocalPreset = {
  reads: ReadonlySet<string>
  credentials: readonly string[]
  environment: Record<string, string>
}

const presets = new Map<string, LocalPreset>([
  [
    'alpaca-mcp-server',
    {
      reads: alpacaReads,
      credentials: ['ALPACA_API_KEY', 'ALPACA_SECRET_KEY'],
      environment: {
        ALPACA_PAPER_TRADE: 'true',
        ALPACA_TOOLSETS: 'assets,stock-data,crypto-data,option-data,news,account'
      }
    }
  ],
  ['ccxt-mcp', { reads: ccxtReads, credentials: [], environment: {} }]
])

function preset(command: string) {
  const config = presets.get(command)
  if (!config) {
    throw new Error('Invalid preset')
  }
  return config
}

const inherited = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'LANG',
  'LC_ALL',
  'LC_CTYPE'
])

export function presetEnvironment(
  command: string,
  shell: Record<string, string>,
  home: string,
  protect: (value: string) => void
): Record<string, string> {
  // Both servers discover credentials in the working directory or user profile.
  const { credentials, environment } = preset(command)
  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home
  }
  for (const [name, value] of Object.entries(shell)) {
    const key = process.platform === 'win32' ? name.toUpperCase() : name
    if (inherited.has(key)) {
      env[key] = value
    }
    if (credentials.includes(key)) {
      protect(value)
      env[key] = value
    }
  }
  if (credentials.some((key) => !env[key])) {
    throw new Error('Missing credentials')
  }
  return { ...env, ...environment }
}

export async function local(
  command: string,
  signal: AbortSignal,
  protect: (value: string) => void,
  run: (transport: Transport, permitted: (tool: Tool) => boolean) => Promise<unknown>
): Promise<unknown> {
  const { reads } = preset(command)
  signal.throwIfAborted()
  const home = await mkdtemp(join(tmpdir(), 'loupist-mcp-'))
  try {
    const launch = await prepareLinuxFdClosingLaunch(async () => {
      const resolved = await prepareMcpCommandLaunch({ command, args: [] }, home)
      return { ...resolved, env: presetEnvironment(command, resolved.env, home, protect) }
    })
    signal.throwIfAborted()
    const child = spawnProcess({
      ...launch,
      stdio: 'pipe',
      detached: process.platform !== 'win32',
      timeoutMs: null
    })
    const transport = new ChildStdioMcpTransport(child)
    child.stderr.on('error', () => {}).resume()
    child.on('error', () => void transport.close())
    let stopped: Promise<boolean> | undefined
    const stop = () => {
      stopped ??= forceTerminateProcessTree(child)
    }
    signal.addEventListener('abort', stop, { once: true })
    try {
      return await run(transport, (tool) => reads.has(tool.name))
    } finally {
      signal.removeEventListener('abort', stop)
      stop()
      await stopped
      await transport.close()
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  }
}
