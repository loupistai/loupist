import { realpath } from 'node:fs/promises'
import { runProcess } from '@orca/process-host'
import {
  PROFILE_STATE_RECOVERY_FLAG,
  PROFILE_STATE_RECOVERY_RESULT_PREFIX,
  profileStateRecoveryResponseSchema,
  type ProfileStateRecoveryRequest,
  type ProfileStateRollbackResult
} from '../../../shared/orca-profiles/profile-state-recovery-command'
import {
  getExecutableAppArgs,
  resolveAppChildCwd,
  resolveForegroundOrcaExecutable,
  appLaunchEnv
} from '../orca-app-executable'
import { RuntimeClientError } from '../connection/types'
import { canStartOrcaServer } from '../app-launch/serve-app-launcher'

export function canLaunchProfileStateRecovery(): boolean {
  return canStartOrcaServer(process.env)
}

export async function launchProfileStateRecovery(
  request: ProfileStateRecoveryRequest
): Promise<ProfileStateRollbackResult> {
  const executable = resolveForegroundOrcaExecutable()
  const userDataPath = await realpath(request.userDataPath)
  if (userDataPath !== request.userDataPath) {
    throw new RuntimeClientError('runtime_error', 'Profile recovery root changed before launch.')
  }
  const response = await runProcess({
    program: executable,
    args: [
      ...getExecutableAppArgs(executable),
      '--serve',
      PROFILE_STATE_RECOVERY_FLAG,
      JSON.stringify({ ...request, userDataPath, cliParentPid: process.pid })
    ],
    cwd: resolveAppChildCwd(userDataPath),
    env: {
      ...appLaunchEnv(),
      ORCA_BACKGROUND_LAUNCH: '1',
      ORCA_USER_DATA_PATH: userDataPath
    },
    // Recovery may copy large backups; the lock owner must finish or be explicitly terminated.
    timeoutMs: null
  })
  const lines = response.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith(PROFILE_STATE_RECOVERY_RESULT_PREFIX))
  if (!response.outputTruncated && lines.length === 1) {
    let parsed: unknown
    try {
      parsed = JSON.parse(lines[0].slice(PROFILE_STATE_RECOVERY_RESULT_PREFIX.length))
    } catch {
      throw new RuntimeClientError(
        'runtime_error',
        'Loupist recovery returned an invalid response. Inspect retained recovery artifacts before retrying.'
      )
    }
    const result = profileStateRecoveryResponseSchema.safeParse(parsed)
    if (result.success) {
      if (!result.data.ok) {
        throw new RuntimeClientError(result.data.code, result.data.message)
      }
      if (response.code === 0 && !response.signal && !response.timedOut) {
        return result.data.result
      }
    }
  }
  throw new RuntimeClientError(
    'runtime_error',
    'Loupist recovery did not complete successfully. Inspect retained recovery artifacts before retrying.',
    {
      exitCode: response.code,
      signal: response.signal,
      timedOut: response.timedOut,
      outputTruncated: response.outputTruncated ?? false,
      stderr: response.stderr.trim().slice(-4096)
    }
  )
}
