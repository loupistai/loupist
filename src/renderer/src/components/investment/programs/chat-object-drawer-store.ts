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
    }

type ChatObjectDrawerState = {
  target: ChatObjectDrawerTarget | null
  open: (target: ChatObjectDrawerTarget) => void
  close: () => void
}

export const useChatObjectDrawerStore = create<ChatObjectDrawerState>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null })
}))

export function openChatObjectDrawer(target: ChatObjectDrawerTarget): void {
  useChatObjectDrawerStore.getState().open(target)
}

export function closeChatObjectDrawer(): void {
  useChatObjectDrawerStore.getState().close()
}

export function openInlineObjectLinkDrawer(link: LoupistObjectLink, scope: Context): boolean {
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
      workspaceName: scope.workspaceName
    })
    return true
  }
  return false
}
