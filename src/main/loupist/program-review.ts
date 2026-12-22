import { lifecycle } from '../core-desktop/lifecycle-coordinator'
import type { Program } from '../../shared/rpc-contract/program-params'
import { requireThat } from './contract'
import type { Approve } from './program-controls'

export async function reviewProgram(
  program: Program,
  grant: boolean,
  key: string,
  approve?: Approve
) {
  const abort = new AbortController()
  lifecycle.assertOpen()
  const release = lifecycle.register({
    inspect: () => [
      { severity: 'confirm-interrupt', code: 'approval', label: program.name, id: key }
    ],
    interrupt: () => abort.abort()
  })
  try {
    requireThat(
      approve && (await approve(program, grant, abort.signal)) && !abort.signal.aborted,
      'approval_required'
    )
    lifecycle.assertOpen()
  } finally {
    release()
  }
}
