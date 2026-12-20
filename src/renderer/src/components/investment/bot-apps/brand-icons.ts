import alpaca from './brands/alpaca.png'
import alphavantage from './brands/alphavantage.png'
import binance from './brands/binance.svg'
import bithumb from './brands/bithumb.png'
import ccxt from './brands/ccxt.png'
import coingecko from './brands/coingecko.png'
import dart from './brands/dart.svg'
import defillama from './brands/defillama.png'
import ecos from './brands/ecos.png'
import eodhd from './brands/eodhd.png'
import fmp from './brands/fmp.png'
import fred from './brands/fred.png'
import ibkr from './brands/ibkr.png'
import kis from './brands/kis.png'
import kiwoom from './brands/kiwoom.svg'
import krx from './brands/krx.png'
import quartr from './brands/quartr.png'
import sec from './brands/sec.png'
import toss from './brands/toss.png'
import upbit from './brands/upbit.png'

const icons: Readonly<Record<string, string>> = {
  alpaca,
  alphavantage,
  binance,
  bithumb,
  ccxt,
  coingecko,
  dart,
  defillama,
  ecos,
  eodhd,
  fmp,
  fred,
  ibkr,
  kis,
  kiwoom,
  krx,
  quartr,
  sec,
  toss,
  upbit,
  'binance-public': binance,
  'defillama-public': defillama
}

export function getBrandIcon(id: string): string | undefined {
  return icons[id]
}
