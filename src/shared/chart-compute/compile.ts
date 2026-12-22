import { LoupistDomainError } from '../loupist/domain-error'
import { averages } from './averages'
import { pivots } from './levels'
import { oscillator } from './oscillators'
import { volatility } from './volatility'
import { commodity } from './cci'
import type { StudyInstance } from './model'
import { directional, macd, relativeStrength, roc, stochastic } from './momentum'
import { atr, type Calculate } from './rolling'
import { bands, ichimoku, parabolic, supertrend } from './trend'
import { cmf, mfi, obv, vwap, volumeStudy } from './volume'

export function compileStudy(study: StudyInstance): Calculate {
  const p = study.params
  const n = Number(p.length)
  switch (study.origin.type) {
    case 'SCRIPT':
      throw new LoupistDomainError('Use the Chart Script kernel')
    case 'DEMA':
    case 'TEMA':
    case 'SMMA':
    case 'VWMA':
    case 'ALMA':
    case 'KAMA':
    case 'LSMA':
    case 'MCGINLEY':
    case 'ALLIGATOR':
    case 'SMA':
    case 'EMA':
    case 'WMA':
    case 'HMA':
    case 'MA_RIBBON':
    case 'VOL':
      return averages(study)
    case 'VWAP':
      return vwap(p)
    case 'ZIGZAG':
      return ({ source }) => ({ zigzag: source })
    case 'PIVOT_POINTS':
      return pivots(p)
    case 'ENVELOPES':
    case 'LINREG_CHANNEL':
    case 'PRICE_CHANNEL':
    case 'BB':
    case 'BBW':
    case 'KC':
    case 'DC':
      return bands(study)
    case 'SUPERTREND':
      return supertrend(p)
    case 'PSAR':
      return parabolic(p)
    case 'ICHIMOKU':
      return ichimoku(p)
    case 'OBV':
      return obv(p)
    case 'CMF':
      return cmf(n)
    case 'MFI':
      return mfi(n)
    case 'RSI':
      return relativeStrength(p)
    case 'MACD':
      return macd(p)
    case 'STOCH':
    case 'STOCH_RSI':
    case 'KDJ':
    case 'WILLR':
      return stochastic(study)
    case 'CCI':
      return commodity(n)
    case 'ROC':
      return roc(n)
    case 'ATR': {
      const range = atr(n, p.method)
      return (bar, commit) => ({ atr: range(bar, commit) })
    }
    case 'AROON':
    case 'AROON_OSC':
    case 'TRIX':
    case 'AO':
    case 'UO':
    case 'MOM':
    case 'CMO':
    case 'DPO':
    case 'TSI':
    case 'FISHER':
    case 'COPPOCK':
    case 'BOP':
    case 'VORTEX':
    case 'KST':
    case 'ELDER_RAY':
    case 'RVI':
      return oscillator(study.origin.type, p)
    case 'ADL':
    case 'CHAIKIN_OSC':
    case 'FORCE_INDEX':
    case 'EOM':
    case 'PVT':
    case 'NVI':
    case 'PVI':
    case 'KLINGER':
    case 'VOL_OSC':
    case 'RVOL':
      return volumeStudy(study.origin.type, p)
    case 'HV':
    case 'CHOP':
    case 'NATR':
    case 'STDDEV':
    case 'MASS_INDEX':
    case 'ULCER':
    case 'CHAIKIN_VOL':
    case 'SQUEEZE':
      return volatility(study.origin.type, p)
    case 'ADX':
      return directional(p)
  }
}
