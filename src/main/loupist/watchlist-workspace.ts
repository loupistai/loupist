import { getMainSystemLocale } from '../i18n/main-i18n'
import type { MarketReader } from './bot-market-read'
import { profileStorage } from './storage/client'
import { resolveWatchOwner } from './watchlist-owner'
import { registerBotSources } from './bot-source'
import { registerInvestmentControl, runWatchCommand } from './watchlist-control'
import { investmentEvents } from './investment-events'
import { requireThat } from './contract'
import type { LiveQuotes } from './live-quotes'
import { projectData } from './project-data'
import { chartScope, watchlistScope } from './investment-storage'
import { getCanonicalUserDataPath } from '../persistence/loading-store/user-data-path'
import { readStoreInstallationId } from '../runtime/hosts/platform-probe/host-descriptor'
import type { mainProcessState } from '../startup/main-process-state'
import { isHostShuttingDown } from '../startup/quit/host-shutdown-state'
import type { createAssetProfile } from './asset-session'

export function bindWorkspaceAssets(
  state: typeof mainProcessState,
  assets: ReturnType<typeof createAssetProfile>,
  quotes: LiveQuotes,
  stopped: () => boolean
) {
  const { store, activeOrcaProfile: active, profileStateAdmission: admission } = state
  const { runtime, orcaAccount: account } = state.core
  requireThat(store && active && admission && runtime && account, 'Profile unavailable')
  const { profile, profileDirectory: directory } = active
  const profileCurrent = () => {
    admission.assertActive()
    const auth = account.getAuthStatus()
    return (
      !stopped() &&
      !state.isQuitting &&
      !isHostShuttingDown() &&
      state.store === store &&
      state.activeOrcaProfile === active &&
      state.profileStateAdmission === admission &&
      state.core.runtime === runtime &&
      state.core.orcaAccount === account &&
      store.getProfileStorageDirectory() === directory &&
      auth.activeProfileId === profile.id &&
      !auth.managedGate?.blocked &&
      !auth.credentialError &&
      !auth.cloud &&
      (auth.state === 'local' || auth.state === 'unconfigured')
    )
  }

  const workspaceSession = async (
    selector: string | undefined,
    attached: () => boolean,
    signal: AbortSignal,
    close: () => void,
    notify: boolean | 'owner-cli' = false,
    reader?: MarketReader,
    watchHost = 'local'
  ) => {
    requireThat(attached(), 'Profile unavailable')
    const binding = selector
      ? await resolveWatchOwner(runtime, store, selector, reader, watchHost)
      : undefined
    const installation = await readStoreInstallationId(
      runtime.getRuntimeId(),
      getCanonicalUserDataPath()
    )
    requireThat(installation, 'Installation unavailable')
    const scope = binding
      ? watchlistScope(installation, profile, 'project', binding.owner)
      : 'catalog'
    const chart =
      binding && chartScope(scope, binding.workspace, binding.instance, binding.directory)
    const data =
      binding &&
      (await projectData(directory, installation, profile, {
        ...binding,
        current: () => attached() && binding.current()
      }))
    const session = assets.connect({
      scope: data?.watch ?? scope,
      onAdded:
        notify && binding && watchHost === 'local'
          ? investmentEvents(
              binding.workspace,
              () => profileCurrent() && binding.current(),
              binding.owner.id,
              notify === 'owner-cli'
            ).watchlist
          : undefined,
      quotes:
        chart && watchHost === 'local' ? (entries) => quotes.snapshot(chart, entries) : undefined,
      signal,
      current: () => attached() && (binding ? binding.current() : !reader || reader.current()),
      close
    })
    return session && { ...session, chartScope: data?.chart }
  }
  const stopSources = registerBotSources(runtime, store, profileCurrent, getMainSystemLocale())
  const stopControl = registerInvestmentControl(async (command, reader, ownerAdd, caller) => {
    const controller = new AbortController()
    const stop = () => controller.abort()
    const unsubscribe = account.onSignOutStarted(stop)
    const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal
    try {
      const session = await workspaceSession(
        command.selector,
        () => !signal.aborted && profileCurrent(),
        signal,
        stop,
        ownerAdd ? 'owner-cli' : false,
        reader
      )
      requireThat(session, 'Investment service unavailable')
      return await runWatchCommand(
        session,
        command,
        (ids) => {
          requireThat(session.chartScope, 'Workspace unavailable')
          return profileStorage(directory).watchCharts(session.chartScope, ids, session.current)
        },
        !reader || Boolean(reader.workspaceId || reader.source)
      )
    } finally {
      unsubscribe()
      stop()
    }
  })
  return {
    profileCurrent,
    workspaceSession,
    unregister: () => {
      stopSources()
      stopControl()
    }
  }
}
