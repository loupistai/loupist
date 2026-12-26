import type {
  ProgramRequest,
  ProgramControl
} from '../../../../../shared/rpc-contract/program-params'

export async function requestProgram(request: ProgramRequest | ProgramControl) {
  const api = window.api.loupist
  if (!api) {
    throw new Error('unavailable')
  }
  return api.programs(request)
}
