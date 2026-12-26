import { useAppStoreFields } from '@/store/use-app-store-keys'

export function useLoupistResearchActivityFlags(
  isFolder: boolean,
  isBot: boolean,
  isGroupHome: boolean,
  hasMultiRepoGitMembers: boolean
): { isPureResearchWorkspace: boolean; showDevTools: boolean } {
  const isPureResearchWorkspace = isFolder && !isBot && !isGroupHome && !hasMultiRepoGitMembers
  const showDevTools = useAppStoreFields(
    ['rightSidebarRouteRequestId', 'rightSidebarTab'],
    (s) =>
      s.rightSidebarRouteRequestId > 0 &&
      (s.rightSidebarTab === 'explorer' ||
        s.rightSidebarTab === 'source-control' ||
        s.rightSidebarTab === 'checks' ||
        s.rightSidebarTab === 'workspaces' ||
        s.rightSidebarTab === 'pr-checks')
  )
  return { isPureResearchWorkspace, showDevTools }
}
