import { useContext, useMemo } from 'react'
import { Terminal } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStoreFields } from '@/store/use-app-store-keys'
import { workspaceOwnerKeys } from '@/lib/workspace/ownership/worktree-runtime-owner-state'
import { Button } from '../ui/button'
import { SecuritySurface } from '../ui/security-surface'
import {
  ProgramCommand,
  ProgramControls,
  ProgramStatus
} from '../investment/programs/ProgramControls'
import { ProgramTargetNames, ProgramTargetSummary } from '../investment/programs/ProgramTargets'
import { usePrograms } from '../automations/workspace-automation-scope'
import { useInvestmentContext } from '../investment/investment-context'
import { investmentSessionTabs } from '../investment/investment-sessions'
import { openChatObject } from '../investment/open-chat-object'
import { NativeChatCardAvatar, NativeChatCardFrame } from './NativeChatCardFrame'
import { NativeChatMarkdownImageOwnerContext } from './media/images/native-chat-markdown-image-owner'
import { linkedProgramIds } from './markdown/native-chat-program-links'

export default function NativeChatProgramCards({ markdown }: { markdown: string }) {
  const t = useTranslate()
  const ids = useMemo(() => linkedProgramIds(markdown), [markdown])
  const owner = useContext(NativeChatMarkdownImageOwnerContext)
  const source = owner?.fileLinkContext
  const scope = useInvestmentContext()
  const workspace = useAppStoreFields(
    [...workspaceOwnerKeys, 'unifiedTabsByWorktree', 'groupsByWorktree'],
    (state) => {
      if (
        !ids.length ||
        !owner?.isVisible ||
        !source?.sourceTabId ||
        source.runtimeEnvironmentId ||
        owner.runtimeContext?.expectedExecutionHostId !== 'local' ||
        owner.runtimeContext.target.kind !== 'local' ||
        owner.runtimeContext.worktreeId !== source.worktreeId ||
        scope?.host !== 'local' ||
        scope.kind !== 'project' ||
        scope.workspace !== source.worktreeId
      ) {
        return
      }
      const active = investmentSessionTabs(state, scope).some(
        (tab) =>
          (tab.id === source.sourceTabId || tab.entityId === source.sourceTabId) &&
          state.groupsByWorktree[scope.workspace]?.some(
            (group) => group.id === tab.groupId && group.activeTabId === tab.id
          )
      )
      return active ? scope.workspace : undefined
    }
  )
  const group = usePrograms(workspace)?.[0]
  if (!workspace || !scope || !source || !group?.items) {
    return null
  }
  const programs = group.items.filter((p) => ids.includes(p.id))
  if (!programs.length) {
    return null
  }
  return (
    <ProgramTargetNames selector={`id:${workspace}`} programs={programs}>
      {programs.map((p) => (
        <SecuritySurface key={p.revision}>
          <div className="mt-3">
            <NativeChatCardFrame
              security
              avatar={
                <NativeChatCardAvatar>
                  <Terminal className="size-4" />
                </NativeChatCardAvatar>
              }
              heading={
                <>
                  {t('investment.programs.title', 'My code')} · {scope.workspaceName}
                </>
              }
              title={p.name}
              status={<ProgramStatus p={p} />}
              footer={
                <ProgramControls p={p} workspace={workspace}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={async () => {
                      if (!(await openChatObject(`loupist:programs/${p.id}`, source))) {
                        toast.error(
                          t(
                            'investment.unavailable',
                            'This view is unavailable in the current workspace.'
                          )
                        )
                      }
                    }}
                  >
                    {t('investment.programs.view', 'View in Automations')}
                  </Button>
                </ProgramControls>
              }
            >
              <div className="mt-2 space-y-2">
                <ProgramTargetSummary targets={p.targets} />
                <ProgramCommand p={p} />
              </div>
            </NativeChatCardFrame>
          </div>
        </SecuritySurface>
      ))}
    </ProgramTargetNames>
  )
}
