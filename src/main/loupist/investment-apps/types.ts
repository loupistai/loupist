import {
  investmentProblems,
  type InvestmentProblem
} from '../../../shared/loupist/investment-problems'

export function denied(reason: InvestmentProblem) {
  return Object.assign(new Response(investmentProblems[reason], { status: 403 }), {
    managedProblem: reason
  })
}

export class VerificationError extends Error {
  constructor(readonly reason: 'AUTH' | 'ACCESS' | 'NETWORK' | 'SERVICE') {
    super(`INVESTMENT_${reason}`)
  }
}

export type Context = {
  id: string
  environment: 'paper' | 'live'
  fields: Record<string, string>
  request: (url: string, init?: RequestInit) => Promise<unknown>
  protect: (secret: string) => void
}
export type Order = { symbol: string; side: 'buy' | 'sell'; quantity: string; price: string }

export function isResponseObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
