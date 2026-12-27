import { canFreeBrowserGuest } from '../../guest-lifecycle/browser-guest-freeing'
import { canAttemptBrowserGuestUnload } from '../../guest-lifecycle/navigation/browser-guest-unload-policy'
import {
  probeAndFreeBrowserClientPage,
  type ClientPageUnloadProbe
} from './browser-client-page-free-probe'
import type {
  BrowserClientPageMemorySaverHost,
  WakeEntry
} from './browser-client-page-freed-operations'
import type { FreedPage } from './browser-client-page-freed-record'
import type { HostedClientPage } from './browser-client-page-memory-registry'
import { prepareClientPageClose } from './browser-client-page-relocation-guard'

/** Discard and close admission share the live wake, command and unload-probe state. */
export abstract class BrowserClientPageDiscard {
  readonly freed = new Map<string, FreedPage>()
  protected readonly waking = new Map<string, WakeEntry>()
  protected readonly probing = new Map<string, ClientPageUnloadProbe>()
  protected readonly busy = new Map<string, number>()
  protected readonly lifetime = new AbortController()
  protected wakeEpoch = new AbortController()

  constructor(protected readonly host: BrowserClientPageMemorySaverHost) {}

  pagesForWindowClose(rendererId: number): HostedClientPage[] {
    const { host } = this
    const candidates: HostedClientPage[] = []
    for (const [id, page] of host.pages) {
      if (page.renderer.rendererWebContentsId !== rendererId) {
        continue
      }
      const { generation, renderer } = page
      candidates.push({
        page,
        prepareClose: async () => {
          const guest = host.dependencies.readGuest?.(page.registration.webContentsId)
          if (!guest) {
            return () => false
          }
          const signal = AbortSignal.any([this.lifetime.signal, this.wakeEpoch.signal])
          return prepareClientPageClose(
            guest,
            signal,
            () =>
              !signal.aborted &&
              !this.busy.has(id) &&
              !this.waking.has(id) &&
              !this.probing.has(id) &&
              host.pages.get(id) === page &&
              host.isSettled(id) &&
              page.generation === generation &&
              page.renderer === renderer &&
              renderer.isCurrent() &&
              !page.retiring &&
              !page.reconciling &&
              page.inventory.state === 'active' &&
              page.registration.webContentsId === guest.id &&
              host.dependencies.readGuest?.(guest.id) === guest
          )
        }
      })
    }
    return candidates
  }

  ownsGuest(browserPageId: string, guestId: number): boolean {
    return this.host.pages.get(browserPageId)?.registration.webContentsId === guestId
  }

  canFree(browserPageId: string, guest: Electron.WebContents, checking = false): boolean {
    const page = this.host.pages.get(browserPageId)
    return Boolean(
      page &&
      page.registration.webContentsId === guest.id &&
      !page.retiring &&
      !page.reconciling &&
      page.inventory.state === 'active' &&
      !this.busy.has(browserPageId) &&
      (checking || (!this.probing.has(browserPageId) && canAttemptBrowserGuestUnload(guest))) &&
      this.host.isSettled(browserPageId) &&
      canFreeBrowserGuest(guest)
    )
  }

  async free(
    browserPageId: string,
    guest: Electron.WebContents,
    admitted: () => boolean
  ): Promise<boolean> {
    const page = this.host.pages.get(browserPageId)
    if (!page || !this.canFree(browserPageId, guest)) {
      return false
    }
    return probeAndFreeBrowserClientPage({
      browserPageId,
      page,
      guest,
      host: this.host,
      freedPages: this.freed,
      probing: this.probing,
      lifetimeSignal: this.lifetime.signal,
      canClose: () => admitted() && this.canFree(browserPageId, guest, true)
    })
  }

  cancelRelocationFromSource(id: string, sourceId: number): void {
    const probe = this.probing.get(id)
    if (probe?.relocation?.sourceId === sourceId) {
      probe.abort()
    }
  }
}
