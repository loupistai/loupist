import {
  LoupistDomainError,
  storageDetails,
  storageUnavailable,
  type SerializedDomainError
} from '../../../shared/loupist/domain-error'
import { failureStage } from './stage'
import { KnowledgeFailure } from '../knowledge-boundary'
import type { Operation } from './protocol'

export function storageFailure(op: Operation['op'], error: unknown): SerializedDomainError {
  if (op === 'knowledge') {
    const message =
      error instanceof KnowledgeFailure ||
      (error instanceof Error && ['denied', 'conflict', 'stale'].includes(error.message))
        ? error.message
        : 'unavailable'
    if (message !== 'unavailable' && message !== 'missing-binary') {
      return new LoupistDomainError(message).serialize()
    }
    const stage = failureStage(
      error,
      message === 'missing-binary' ? 'knowledge_addon' : 'operation'
    )
    return new LoupistDomainError(message, undefined, stage).serialize()
  }
  if (error instanceof LoupistDomainError) {
    if (error.code === 'storage_unavailable') {
      return storageUnavailable(failureStage(error, 'operation')).serialize()
    }
    if (error.message !== 'unavailable') {
      return error.serialize()
    }
    return new LoupistDomainError(
      error.message,
      error.code,
      failureStage(error, 'operation')
    ).serialize()
  }
  return storageUnavailable(failureStage(error, op === 'lens' ? 'lens' : 'operation')).serialize()
}

export function fromStorageFailure(error: { code: string; message: string; stage?: unknown }) {
  if (error.stage === undefined && error.code !== 'storage_unavailable') {
    return new LoupistDomainError(error.message, error.code)
  }
  const { stage } = storageDetails(error.stage)
  if (error.message === 'unavailable' || error.message === 'missing-binary') {
    return new LoupistDomainError(error.message, undefined, stage)
  }
  return storageUnavailable(stage)
}

export function workerFailure(error: unknown) {
  if (error instanceof LoupistDomainError) {
    return error
  }
  switch (error instanceof Error ? error.message : '') {
    case 'Storage unavailable':
      return storageUnavailable('worker_drained')
    case 'Storage timeout':
      return new LoupistDomainError('Storage timeout', undefined, 'worker_timeout')
    case 'Storage busy':
      return new LoupistDomainError('Storage busy', undefined, 'worker_busy')
    case 'Storage worker exited':
      return new LoupistDomainError('Storage worker exited', undefined, 'worker_crashed')
    default:
      return storageUnavailable('worker_crashed')
  }
}
