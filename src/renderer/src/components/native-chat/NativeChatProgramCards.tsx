import { useContext, useMemo } from 'react'
import { useAppStoreFields } from '@/store/use-app-store-keys'
import { workspaceOwnerKeys } from '@/lib/workspace/ownership/worktree-runtime-owner-state'
import { ChatAutomationCard } from '../investment/programs/ChatAutomationCard'
import { ChatProgramCard } from '../investment/programs/ChatProgramCard'
import { ProgramTargetNames } from '../investment/programs/ProgramTargets'
import { usePrograms } from '../automations/workspace-automation-scope'
import { useInvestmentContext } from '../investment/investment-context'
import { investmentSessionTabs } from '../investment/investment-sessions'
import { NativeChatMarkdownImageOwnerContext } from './media/images/native-chat-markdown-image-owner'
import { linkedAutomationIds, linkedProgramIds } from './markdown/native-chat-program-links'

export default function NativeChatProgramCards({ markdown }: { markdown: string }) {
  const programIds = useMemo(() => linkedProgramIds(markdown), [markdown])
  const automationIds = useMemo(() => linkedAutomationIds(markdown), [markdown])
  const hasLinks = programIds.length > 0 || automationIds.length > 0
  const owner = useContext(NativeChatMarkdownImageOwnerContext)
  const source = owner?.fileLinkContext
  const scope = useInvestmentContext()
  const active = useAppStoreFields(
    [...workspaceOwnerKeys, 'unifiedTabsByWorktree', 'groupsByWorktree'],
    (state) => {
      if (
        !hasLinks ||
        !owner?.isVisible ||
        !source?.sourceTabId ||
        !scope ||
        scope.workspace !== source.worktreeId
      ) {
        return false
      }
      return investmentSessionTabs(state, scope).some(
        (tab) =>
          (tab.id === source.sourceTabId || tab.entityId === source.sourceTabId) &&
          state.groupsByWorktree[scope.workspace]?.some(
            (group) => group.id === tab.groupId && group.activeTabId === tab.id
          )
      )
    }
  )
  const programWorkspace =
    active &&
    programIds.length > 0 &&
    !source?.runtimeEnvironmentId &&
    owner?.runtimeContext?.expectedExecutionHostId === 'local' &&
    owner.runtimeContext.target.kind === 'local' &&
    owner.runtimeContext.worktreeId === source?.worktreeId &&
    scope?.host === 'local' &&
    scope.kind === 'project'
      ? scope.workspace
      : undefined
  const group = usePrograms(programWorkspace)?.[0]
  if (!active || !scope || !source) {
    return null
  }
  const programs =
    programWorkspace && group?.items ? group.items.filter((p) => programIds.includes(p.id)) : []
  const environmentId =
    source.runtimeEnvironmentId ??
    (owner?.runtimeContext?.target.kind === 'environment'
      ? owner.runtimeContext.target.environmentId
      : null)
  if (!programs.length && !automationIds.length) {
    return null
  }
  return (
    <>
      {programWorkspace && programs.length > 0 ? (
        <ProgramTargetNames selector={`id:${programWorkspace}`} programs={programs}>
          {programs.map((p) => (
            <ChatProgramCard
              key={p.id}
              p={p}
              workspace={programWorkspace}
              workspaceName={scope.workspaceName}
            />
          ))}
        </ProgramTargetNames>
      ) : null}
      {automationIds.map((automationId) => (
        <ChatAutomationCard
          key={automationId}
          automationId={automationId}
          scope={scope}
          environmentId={environmentId}
        />
      ))}
    </>
  )
}
