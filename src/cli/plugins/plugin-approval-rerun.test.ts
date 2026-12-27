import { afterEach, expect, it, vi } from 'vitest'
import { withInvokedCliCommandInErrorData } from '../orchestration/recovery/runtime-compatibility'
import { formatCliError } from '../output/cli-error'
import { RuntimeClient } from '../runtime/client'
import { RuntimeRpcFailureError } from '../runtime/connection/types'
import { perPluginApprovalCommands, perPluginFailureCommands } from './plugin-approval-rerun'
import { translatePluginRpcError } from './plugin-runtime'

afterEach(() => vi.unstubAllEnvs())

it.each(['loupist', 'loupist-dev'])('keeps plugin approvals and retries on %s', (command) => {
  vi.stubEnv('ORCA_DEV_CLI_INVOCATION', command === 'loupist-dev' ? '1' : undefined)
  vi.stubEnv('ORCA_USER_DATA_PATH', undefined)
  const ctx = {
    flags: new Map<string, string | boolean>(),
    client: new RuntimeClient('unused', 1000, null, null),
    cwd: '.',
    json: true,
    rawArgs: ['plugin', 'install', 'acme/orca', '--approve=stale']
  }
  const error = translatePluginRpcError(
    ctx,
    'plugins.install',
    new RuntimeRpcFailureError({
      id: 'test',
      ok: false,
      _meta: { runtimeId: 'test' },
      error: {
        code: 'approval_required',
        message: 'Review',
        data: { approvalFingerprint: 'fresh' }
      }
    })
  )
  const rerun = `${command} plugin install acme/orca --approve fresh`
  expect(error).toMatchObject({ data: { command: rerun } })
  expect(formatCliError(error)).toContain(`run: ${rerun}`)

  ctx.rawArgs = ['plugin', 'update', '--all']
  const pluginKey = 'acme/test'
  const [approval] = perPluginApprovalCommands(ctx, [{ pluginKey, approvalFingerprint: 'fresh' }])
  const [retry] = perPluginFailureCommands(ctx, [{ pluginKey, code: 'failed', message: 'failed' }])
  expect(approval).toContain(`run: ${command} plugin update acme/test --approve fresh`)
  expect(retry).toContain(`run: ${command} plugin update acme/test`)

  const args = "plugin update acme/test --environment 'run: orca dev'"
  expect(
    withInvokedCliCommandInErrorData({
      command: `orca ${args}`,
      nextSteps: [`Retry, run: orca ${args}`]
    })
  ).toEqual({ command: `${command} ${args}`, nextSteps: [`Retry, run: ${command} ${args}`] })
})
