import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useAppStore } from '@/store'
import { BOTS_GROUP_KEY } from '../../../../shared/sidebar-list/sections/group-keys'
import { useInvestmentContext, type Context } from './investment-context'
import { workspaceKey } from './investment-state'
import { WorkspaceObjectTree } from './WorkspaceObjectTree'

type Props = { kind: Context['kind']; onOpen: () => void }

export default function InvestmentSidebar({ kind, onOpen }: Props) {
  const scope = useInvestmentContext(true)
  const hidden = useAppStoreKey(
    'collapsedGroups',
    (groups) => kind === 'bot' && groups.has(BOTS_GROUP_KEY)
  )
  return !hidden && scope?.kind === kind ? (
    <WorkspaceObjectTree
      key={workspaceKey(scope)}
      scope={scope}
      onOpen={() => {
        const state = useAppStore.getState()
        if (state.activeView === 'automations') {
          state.closeAutomationsPage()
        }
        onOpen()
      }}
    />
  ) : null
}
