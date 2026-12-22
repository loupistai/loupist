import { subscribeAppStoreKeys } from '@/store/use-app-store-keys'
import { useAppStore } from '@/store'
import {
  findIndexedFolderWorkspaceOwner,
  findIndexedWorktreeOwnerForHost
} from '@/lib/workspace/ownership/worktree-runtime-owner-index'
import {
  selectFolderWorkspaces,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'
import { parseWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import {
  createInvestmentState,
  ownerKey,
  workspaceKey,
  type InvestmentScope
} from './investment-state'
type Book = ReturnType<typeof createInvestmentState>
const books = new Map<
  string,
  { profile: string | null; book: Book; scopes: Map<string, InvestmentScope> }
>()
let stopTracking: (() => void) | undefined

function pruneBooks() {
  const state = useAppStore.getState()
  for (const [key, { profile, book, scopes }] of books) {
    for (const [id, scope] of scopes) {
      const parsed = parseWorkspaceKey(scope.workspace)
      const folder =
        parsed?.type === 'folder'
          ? findIndexedFolderWorkspaceOwner(
              selectFolderWorkspaces(state),
              parsed.folderWorkspaceId,
              scope.host
            )
          : undefined
      const tree =
        !folder &&
        findIndexedWorktreeOwnerForHost(selectWorktreesByRepo(state), scope.workspace, scope.host)
      if (
        state.activeOrcaProfileId &&
        profile === state.activeOrcaProfileId &&
        ((folder && !folder.isArchived) ||
          (tree && !tree.isArchived && tree.instanceId === scope.instance))
      ) {
        continue
      }
      scopes.delete(id)
      if (book.getState().workspaces.has(id)) {
        const workspaces = new Map(book.getState().workspaces)
        workspaces.delete(id)
        book.setState({ workspaces })
      }
    }
    if (!scopes.size) {
      books.delete(key)
    }
  }
  if (!books.size) {
    stopTracking?.()
    stopTracking = undefined
  }
}

export function bookFor(scope: InvestmentScope) {
  const key = ownerKey(scope)
  let entry = books.get(key)
  if (!entry) {
    entry = {
      profile: useAppStore.getState().activeOrcaProfileId,
      book: createInvestmentState(),
      scopes: new Map()
    }
    books.set(key, entry)
  }
  entry.scopes.set(workspaceKey(scope), scope)
  stopTracking ??= subscribeAppStoreKeys(
    ['activeOrcaProfileId', 'folderWorkspaces', 'worktreesByRepo'],
    pruneBooks
  )
  return entry.book
}
