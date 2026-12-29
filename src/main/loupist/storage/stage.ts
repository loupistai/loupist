import { LoupistDomainError, type StorageStage } from '../../../shared/loupist/domain-error'

// Preserve native errors for retry, rollback and file identity checks until the worker boundary.
const stages = new WeakMap<Error, StorageStage>()

export function atStorageStage(error: unknown, stage: StorageStage): never {
  const failure = error instanceof Error ? error : new Error('Storage unavailable')
  if (!stages.has(failure)) {
    stages.set(failure, stage)
  }
  throw failure
}

export function failureStage(error: unknown, fallback: StorageStage): StorageStage {
  if (error instanceof LoupistDomainError && error.details) {
    return error.details.stage
  }
  return (error instanceof Error && stages.get(error)) || fallback
}
