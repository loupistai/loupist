import { productCopy } from '../../../shared/i18n/product-copy'

export class OrchestrationError extends Error {
  readonly code: string
  readonly data?: unknown

  constructor(code: string, message: string, data?: unknown) {
    super(productCopy(message))
    this.name = 'OrchestrationError'
    this.code = code
    this.data = data
  }
}
