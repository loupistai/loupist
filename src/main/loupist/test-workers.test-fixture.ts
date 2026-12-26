import { inject } from 'vitest'

declare module 'vitest' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- Vitest context requires declaration merging.
  interface ProvidedContext {
    loupistWorkers: Record<
      'storage' | 'database' | 'asset-cache-worker' | 'settings' | 'receipts',
      string
    >
  }
}

export const workerPaths = inject('loupistWorkers')
