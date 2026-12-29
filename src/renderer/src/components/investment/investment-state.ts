import { createStore } from 'zustand/vanilla'
import type { CatalogAsset } from '../../../../shared/asset-catalog'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'

export const knowledgeViews = ['world', 'lens'] as const
export type KnowledgeView = (typeof knowledgeViews)[number]
export type InvestmentView = 'setup' | 'watch' | 'portfolio' | KnowledgeView
export type InvestmentScope = {
  viewer: string
  host: ExecutionHostId
  kind: 'project' | 'bot'
  owner: string
  workspace: string
  instance?: string
}
export type Session = { id: string; label: string }
export type Asset = { name: string; market: string; currency: string; candidate?: CatalogAsset }
export type LensDraft = { body: string; revision: number }
export type Workspace = {
  lensDrafts?: ReadonlyMap<string, ReadonlyMap<string, LensDraft>>
  asset: Asset
  openChartSymbols?: readonly string[]
}
type State = {
  assets: { id: string; asset: Asset }[]
  workspaces: ReadonlyMap<string, Workspace>
}

export function ownerKey(scope: InvestmentScope): string {
  return JSON.stringify([scope.viewer, scope.host, scope.kind, scope.owner])
}

export function workspaceKey(scope: InvestmentScope): string {
  return JSON.stringify([ownerKey(scope), scope.workspace, scope.instance])
}

export function viewEntity(scope: InvestmentScope, view: InvestmentView): string {
  // Only layout identity travels with a tab. Text, viewer and conversation stay in this window.
  return JSON.stringify(['investment', scope.host, scope.kind, scope.owner, scope.instance, view])
}

export const emptyWorkspace: Workspace = {
  asset: { name: '', market: '', currency: '' }
}
export function createInvestmentState() {
  return createStore<State>(() => ({ assets: [], workspaces: new Map() }))
}
type Book = ReturnType<typeof createInvestmentState>

export function workspaceActions(book: Book, scope: InvestmentScope, tabId = '') {
  const key = workspaceKey(scope)
  const read = () => book.getState().workspaces.get(key) ?? emptyWorkspace
  function update(patch: Partial<Workspace>): void {
    book.setState((state) => ({
      workspaces: new Map(state.workspaces).set(key, { ...read(), ...patch })
    }))
  }
  return {
    update(patch: Partial<Pick<Workspace, 'asset' | 'openChartSymbols'>>) {
      update(patch)
    },
    lensDraft(id: string, draft: LensDraft | undefined, saved?: LensDraft) {
      const tabs = new Map(read().lensDrafts)
      const lensDrafts = new Map(tabs.get(tabId))
      if (saved && lensDrafts.get(id) !== saved) {
        return
      }
      if (draft) {
        lensDrafts.set(id, draft)
      } else {
        lensDrafts.delete(id)
      }
      if (lensDrafts.size) {
        tabs.set(tabId, lensDrafts)
      } else {
        tabs.delete(tabId)
      }
      update({ lensDrafts: tabs })
    },
    addAsset() {
      const { asset } = read()
      if (!asset.name.trim()) {
        return
      }
      const entry = { id: createNonSecureContextUuid(), asset }
      book.setState((state) => ({ assets: [...state.assets, entry] }))
      update({ asset: emptyWorkspace.asset })
    },
    removeAsset(id: string) {
      book.setState((state) => ({ assets: state.assets.filter((item) => item.id !== id) }))
    }
  }
}
