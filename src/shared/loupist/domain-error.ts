export type SerializedDomainError = { code: string; message: string }

// Only domain errors may carry text across the storage boundary.
export class LoupistDomainError extends Error {
  constructor(
    message: string,
    readonly code = /^[a-z][a-z_]*$/.test(message) ? message : 'invalid_request'
  ) {
    super(message)
    this.name = 'LoupistDomainError'
  }

  serialize(): SerializedDomainError {
    return { code: this.code, message: this.message }
  }
}
