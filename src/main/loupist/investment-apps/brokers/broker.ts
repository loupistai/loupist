import { isResponseObject, type Order } from '../types'

export type Operation =
  | { kind: 'quote'; symbol: string }
  | { kind: 'balance' }
  | { kind: 'order'; order: Order }

export function response(value: unknown): Record<string, unknown> {
  if (!isResponseObject(value)) {
    throw new Error('Unexpected broker response.')
  }
  return value
}

export function receipt(id: unknown): { orderId: string } {
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('Missing order number.')
  }
  return { orderId: id }
}

export function credentials(...values: string[]): void {
  if (values.some((value) => !value || !/^[!-~]+$/.test(value))) {
    throw new Error('Check your credentials.')
  }
}
