import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { mainProcessState as state } from '../main-process-state'
import { registerHeadlessPtyRuntime } from '../../ipc/pty/register-headless-runtime'
import { handleCodexHomePtySpawned, handlePtyExit } from '../pty-startup/main-process-pty-startup'
import { prepareCodexRuntimeHomeForLaunch } from '../agent-accounts/codex-launch-preparation'
import { prepareCodexSessionResumeForLaunch } from '../agent-accounts/codex-session-resume-launch'

export async function prepareHeadlessPty(runtime: OrcaRuntimeService): Promise<void> {
  // Desktop activation reuses this PTY session, so wait for the selected local provider.
  await state.localPtyStartupReady
  await state.localPtyProviderStartupReady
  await registerHeadlessPtyRuntime(
    runtime,
    prepareCodexRuntimeHomeForLaunch,
    () => state.store!.getSettings(),
    (target) => state.core.claudeRuntimeAuth!.prepareForClaudeLaunch(target),
    state.store!,
    prepareCodexSessionResumeForLaunch,
    { onCodexHomePtySpawned: handleCodexHomePtySpawned, onPtyExit: handlePtyExit }
  )
}
