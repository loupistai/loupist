import { create } from 'zustand'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { LoupistObjectLink } from '../../../../../shared/loupist/object-link'
import type { Context } from '../investment-context'

export type ChatObjectDrawerTarget =
  | {
      kind: 'program'
      workspace: string
      programId: string
      workspaceName?: string
    }
  | {
      kind: 'automation'
      automationId: string
      hostId: ExecutionHostId
      workspaceName?: string
      scope?: Context
      roomBotId?: string
    }

export type ChatObjectDrawerCloseOptions = {
  restoreFocus?: boolean
}

type ChatObjectDrawerState = {
  target: ChatObjectDrawerTarget | null
  mounted: boolean
  returnFocusTo: HTMLElement | null
  suppressFocusReturn: boolean
  open: (target: ChatObjectDrawerTarget) => void
  close: (options?: ChatObjectDrawerCloseOptions) => void
}

export const useChatObjectDrawerStore = create<ChatObjectDrawerState>((set) => ({
  target: null,
  mounted: false,
  returnFocusTo: null,
  suppressFocusReturn: false,
  open: (target) =>
    set((state) => {
      const active = document.activeElement
      const outsideActive =
        active instanceof HTMLElement &&
        active !== document.body &&
        active.closest('[data-slot="sheet-content"]') === null
          ? active
          : null
      const returnFocusTo =
        state.target === null ? outsideActive : (outsideActive ?? state.returnFocusTo)
      return {
        target,
        mounted: true,
        returnFocusTo,
        suppressFocusReturn: false
      }
    }),
  close: (options) =>
    set({
      target: null,
      suppressFocusReturn: options?.restoreFocus === false
    })
}))

export function openChatObjectDrawer(target: ChatObjectDrawerTarget): void {
  useChatObjectDrawerStore.getState().open(target)
}

export function closeChatObjectDrawer(options?: ChatObjectDrawerCloseOptions): void {
  useChatObjectDrawerStore.getState().close(options)
}

export function openInlineObjectLinkDrawer(
  link: LoupistObjectLink,
  scope: Context,
  roomBotId?: string
): boolean {
  if (link.kind === 'programs' && link.id) {
    if (scope.host !== 'local' || scope.kind !== 'project') {
      return false
    }
    openChatObjectDrawer({
      kind: 'program',
      workspace: scope.workspace,
      programId: link.id,
      workspaceName: scope.workspaceName
    })
    return true
  }
  if (link.kind === 'automations' && link.id) {
    openChatObjectDrawer({
      kind: 'automation',
      automationId: link.id,
      hostId: scope.host,
      workspaceName: scope.workspaceName,
      roomBotId,
      scope
    })
    return true
  }
  return false
}
