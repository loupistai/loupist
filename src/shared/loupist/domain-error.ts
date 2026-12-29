const storageStages = [
  'worker_unavailable',
  'worker_crashed',
  'worker_drained',
  'worker_timeout',
  'worker_busy',
  'worker_retirement',
  'worker_reply',
  'profile_path',
  'windows_security_addon',
  'acl',
  'sidecar',
  'file_creation',
  'file_identity',
  'sqlite_runtime',
  'sqlite_open',
  'sqlite_format',
  'sqlite_wal',
  'sqlite_query',
  'knowledge_addon',
  'publication',
  'registration',
  'lens',
  'operation'
] as const
export type StorageStage = (typeof storageStages)[number]
export type StorageDetails = { reason: 'storage_unavailable'; stage: StorageStage }

export function storageDetails(stage: unknown): StorageDetails {
  return {
    reason: 'storage_unavailable',
    stage: storageStages.find((candidate) => candidate === stage) ?? 'operation'
  }
}

export type SerializedDomainError = { code: string; message: string; stage?: StorageStage }

// Only domain errors may carry text across the storage boundary.
export class LoupistDomainError extends Error {
  constructor(
    message: string,
    readonly code = /^[a-z][a-z_]*$/.test(message) ? message : 'invalid_request',
    readonly stage?: StorageStage
  ) {
    super(message)
    this.name = 'LoupistDomainError'
  }

  get details(): StorageDetails | undefined {
    return this.stage === undefined ? undefined : storageDetails(this.stage)
  }

  serialize(): SerializedDomainError {
    const base = { code: this.code, message: this.message }
    return this.details ? { ...base, stage: this.details.stage } : base
  }
}

export function storageUnavailable(stage: StorageStage) {
  return new LoupistDomainError('Storage unavailable', 'storage_unavailable', stage)
}
