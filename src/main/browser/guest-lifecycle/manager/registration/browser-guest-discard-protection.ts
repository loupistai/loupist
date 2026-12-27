import { readBrowserGuestIdleProtection } from './browser-guest-idle-protection'
export {
  setBrowserGuestSemanticVisibility,
  registerBrowserSessionNotificationGrant
} from './browser-guest-idle-protection'
import { installGuestProtectionObserver } from './browser-guest-protection-observer'
import {
  readBrowserGuestCurrentFormData,
  type BrowserPageStateFormData
} from './browser-page-state-form-data'
import type { BrowserGuestDiscardProtection as Protection } from '../../../../../shared/browser/guest-lifecycle/browser-guest-discard-protection'
import { evaluateGuestDiscardProtection, type ProtectionOwner } from './browser-guest-post-latch'
import { readChildFrames } from './browser-guest-subframe-tree'

const owners = new WeakMap<Electron.WebContents, ProtectionOwner>()
// Moves lose form state, while media and PDFs alone only block idle discard.
export function readBrowserGuestRelocationState(
  guest: Electron.WebContents
): 'clean' | 'protected' | 'aborted' {
  const owner = owners.get(guest)
  if (!owner || owner.unavailable || owner.navigating || guest.isDestroyed() || guest.isCrashed()) {
    return 'aborted'
  }
  if (
    owner.currentEdited ||
    owner.dirty ||
    owner.currentPost ||
    owner.pendingSameDocPostCount !== null
  ) {
    return 'protected'
  }
  const children = readChildFrames(guest)
  if (!children || owner.dirty === null) {
    return 'aborted'
  }
  for (const frame of children) {
    const sub = owner.subframes.get(frame)
    if (!sub || sub.navigating || sub.dirty === null) {
      return 'aborted'
    }
    if (sub.edited || sub.dirty || sub.post || sub.pendingSameDocPostCount !== null) {
      return 'protected'
    }
  }
  const post = readBrowserGuestCurrentFormData(guest)
  if (post === 'form-data') {
    noteBrowserGuestFormData(guest, post)
    return 'protected'
  }
  return post === 'unknown' ? 'aborted' : 'clean'
}

export function browserGuestEditRevision(guest: Electron.WebContents): string | null {
  const owner = owners.get(guest)
  const children = readChildFrames(guest)
  if (!owner?.generation || !children) {
    return null
  }
  return JSON.stringify([
    owner.generation,
    ...children.map((frame) => owner.subframes.get(frame)?.generation)
  ])
}

// A fresh challenge catches document.open() stripping the preload's pagehide listener.
export async function refreshBrowserGuestRelocationState(
  guest: Electron.WebContents,
  signal: AbortSignal
): Promise<boolean> {
  const owner = owners.get(guest)
  return Boolean(
    owner &&
    (await owner.refresher.refresh(signal, undefined, 'relocation')) &&
    owners.get(guest) === owner &&
    readBrowserGuestRelocationState(guest) === 'clean'
  )
}

export function invalidateBrowserGuestDiscardProtection(guest: Electron.WebContents): void {
  try {
    owners.get(guest)?.changed()
  } catch {
    // A disposed recipient must not fail a debugger acquisition.
  }
}

export function readBrowserGuestDiscardProtection(guest: Electron.WebContents): Protection {
  return evaluateGuestDiscardProtection(guest, owners.get(guest))
}

export function readBrowserGuestDiscardAdmission(
  guest: Electron.WebContents,
  proactive: boolean
): Protection {
  return readBrowserGuestIdleProtection(guest, readBrowserGuestDiscardProtection(guest), proactive)
}

export function noteBrowserGuestIdleDiscard(guest: Electron.WebContents, state?: Protection): void {
  owners.get(guest)?.refresher.noteIdleDiscard(state)
}

/** Sends a fresh challenge to every live frame before discard and vetoes missing or protected replies. */
export function refreshBrowserGuestDiscardProtection(
  guest: Electron.WebContents,
  signal?: AbortSignal,
  timeoutMs?: number
): Promise<boolean> {
  return owners.get(guest)?.refresher.refresh(signal, timeoutMs) ?? Promise.resolve(false)
}

export function installBrowserGuestDiscardProtection(
  guest: Electron.WebContents,
  changed: (rearmIdle?: boolean) => void,
  kind: 'browser' | 'document' = 'browser'
): () => void {
  return installGuestProtectionObserver(owners, guest, changed, kind)
}

export function protectBrowserGuestMedia(guest: Electron.WebContents): void {
  const owner = owners.get(guest)
  if (owner) {
    owner.mediaGranted = true
  }
}

/** A discard read the current page's form data; latch permanently only when no child frames exist. */
export function noteBrowserGuestFormData(
  guest: Electron.WebContents,
  formData: BrowserPageStateFormData
): void {
  const owner = owners.get(guest)
  if (!owner || formData !== 'form-data') {
    return
  }
  owner.resetProvenZeroPost()
  if (readChildFrames(guest)?.length === 0) {
    owner.currentPost = true
  }
}
