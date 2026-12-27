import {
  buildConfiguredProxyEnv,
  buildLaunchProxyEnv
} from '../../../../shared/network/network-proxy'
import type { PtySpawnOperationState, PtySpawnExecutionFacts } from './spawn-operation-state'
import { resolveLocalWindowsAgentStartupShell } from '../../../../shared/shell/launch/windows-terminal-shell'
import { resolveStartupShell } from '../../../../shared/agent-launch/startup/tui-agent-startup-shell'
import {
  captureSavedResumeCleanup,
  chooseSavedResumeFreshLaunch,
  resumeSpawnRefusal,
  type ResumeSpawnAdmission,
  type ResumeSpawnRefusal
} from '../host-env/saved-resume-admission'

/** Capture the acquired pane's source once; only the physical-fresh branch judges its launch. */
export async function prepareSavedPtyResume(
  ctx: PtySpawnOperationState,
  facts: PtySpawnExecutionFacts
) {
  const args = ctx.args
  args.launchConfig = facts.launchConfig
  const captured: ResumeSpawnAdmission | null =
    args.resumeOrigin === 'saved' && args.launchAgent && args.resumeProviderSession
      ? {
          verdict: 'admitted',
          refused: { agent: args.launchAgent, providerSession: args.resumeProviderSession }
        }
      : null
  await captureSavedResumeCleanup(
    ctx.deps.runtime,
    ctx.deps.store,
    facts.savedResumePaneKey ?? null,
    captured,
    args.worktreeId
  )
  return async (inherited?: ResumeSpawnRefusal): Promise<void> => {
    ctx.spawnOptions.env = { ...ctx.spawnOptions.env }
    ctx.resumeAdmission =
      inherited ??
      (await chooseSavedResumeFreshLaunch(
        ctx.deps.runtime,
        args,
        ctx.expectedWslDistro,
        ctx.spawnOptions,
        // A restart is the user's own resume, even of a conversation open twice.
        args.replacesPtyId === undefined ? (facts.savedResumePaneKey ?? null) : null
      ))
    if (captured && ctx.resumeAdmission) {
      ctx.resumeAdmission = {
        ...ctx.resumeAdmission,
        refused: captured.refused,
        sourceRecord: captured.sourceRecord
      }
    }
    if (resumeSpawnRefusal(ctx.resumeAdmission)) {
      // The daemon's host env already mirrors agent proxy overrides into both spellings.
      if (ctx.isDaemonHostSpawn) {
        const overrides = buildLaunchProxyEnv(undefined, facts.launchConfig?.agentEnv)
        const defaults = buildConfiguredProxyEnv(ctx.deps.getSettings?.())
        const env = ctx.spawnOptions.env
        for (const [key, value] of Object.entries(overrides)) {
          if (env[key] === value) {
            delete env[key]
          }
          if (defaults[key] !== undefined) {
            env[key] ??= defaults[key]
          }
        }
      }
      ctx.validateCodexResumeDispatch = undefined
      facts.suppressRefusedLaunch?.()
      return
    }
    // Only the admitted physical start gets a snapshot. Keep it out of the saved launch recipe.
    const { launchAgent, worktreeId } = args
    const recorded = args.launchConfig?.agentCommand
    const pane = facts.paneKey
    const { command, env, shellOverride, envToDelete } = ctx.spawnOptions
    if (
      command &&
      launchAgent &&
      recorded &&
      worktreeId &&
      pane &&
      !args.connectionId &&
      ctx.codexSelectionTarget.runtime === 'host' &&
      !ctx.expectedWslDistro &&
      !ctx.spawnOptions.attachOnly &&
      !args.env?.ORCA_AGENT_SESSION_ID &&
      !args.env?.ORCA_STRUCTURED_SESSION
    ) {
      const shell = resolveLocalWindowsAgentStartupShell({
        platform: process.platform,
        isRemote: false,
        terminalWindowsShell: shellOverride ?? ctx.deps.getSettings?.()?.terminalWindowsShell,
        gitBashAvailable: ctx.gitBashAvailable
      })
      const launch = await import('../../../loupist/context/terminal-context')
        .then(({ withTerminalContext }) =>
          withTerminalContext({
            agent: launchAgent,
            command,
            env,
            envToDelete,
            shell: resolveStartupShell(process.platform, shell),
            recorded,
            workspaceId: worktreeId,
            pane,
            daemon: ctx.isDaemonHostSpawn,
            codexHome: ctx.spawnOptions.codexHomePathOverride?.value,
            cwd: ctx.cwd
          })
        )
        .catch(() => {
          console.warn('[Loupist] Workspace instructions unavailable for this terminal.')
          return null
        })
      if (launch) {
        Object.assign(ctx.spawnOptions, launch)
      }
    }
  }
}
