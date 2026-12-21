import { useEffect, useRef, useState } from 'react'
import { ChevronRight, Folder, Plus } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import { Button } from '../../ui/button'
import { AddProgramDialog } from './ProgramForm'
import { LocalProgramRow } from './LocalProgramRow'
import { programWorkspaceInfo } from './ProgramControls'
import { ProgramTargetNames } from './ProgramTargets'
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '../../ui/collapsible'
import { SecuritySurface } from '../../ui/security-surface'
import type { ProgramGroup } from '../../automations/workspace-automation-scope'
import type { Context } from '../investment-context'

type Props = {
  scope: Context | null
  link?: { workspace: string; id?: string }
  groups: ProgramGroup[]
  agent: TuiAgent
  query: string
}

export function LocalPrograms({ scope, link, groups, agent, query }: Props) {
  const t = useTranslate()
  const [addingWorkspace, setAddingWorkspace] = useState<{
    workspace: string
    name: string
  } | null>(null)

  const [collapsedFor, setCollapsedFor] = useState<string | Props['link']>(undefined)
  const normalizedQuery = query.trim().toLowerCase()
  const activeWorkspaceKey = scope?.host === 'local' ? scope.workspace : undefined
  const activeGroup = activeWorkspaceKey
    ? groups.find((group) => group.workspace === activeWorkspaceKey)
    : undefined
  const activeWorkspaceName = activeGroup
    ? (scope?.workspaceName ??
      programWorkspaceInfo(activeGroup.workspace)?.name ??
      activeGroup.workspace)
    : undefined
  const settled = groups.every((group) => group.items !== undefined || group.failed)
  const section = useRef<HTMLElement>(null)
  const linked = link && !normalizedQuery && activeWorkspaceKey === link.workspace && settled
  const selected = linked && activeGroup?.items?.find((item) => item.id === link.id)
  const context = linked ? link : normalizedQuery
  const open = collapsedFor !== context
  useEffect(() => {
    if (open && linked && !selected) {
      section.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [open, linked, selected])
  if (!groups.length) {
    return null
  }
  const filteredGroups = groups.map((group) => {
    const items = group.items?.filter((p) =>
      [p.name, p.command, ...p.args, ...(p.targets ?? []).map((target) => target.id)]
        .join(' ')
        .toLowerCase()
        .includes(normalizedQuery)
    )
    return { group, items }
  })
  const visibleGroups = filteredGroups.filter(
    ({ group, items }) => group.failed || Boolean(items?.length)
  )
  const visibleCount = filteredGroups.reduce((sum, entry) => sum + (entry.items?.length ?? 0), 0)
  const showEmptyRow = visibleGroups.length === 0 && settled
  return (
    <>
      <SecuritySurface>
        <section
          ref={section}
          data-local-programs=""
          className="@container mt-3 overflow-hidden border-y border-border bg-background text-foreground"
        >
          <Collapsible
            open={open}
            onOpenChange={(next) => setCollapsedFor(next ? undefined : context)}
          >
            <div className="flex items-center justify-between gap-2 pr-(--rail-page-gutter)">
              <h3 className="min-w-0 flex-1">
                <CollapsibleTrigger variant="full-bleed-row" className="justify-start">
                  <span className="flex min-w-0 items-center gap-2 px-(--rail-page-gutter) py-1">
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground group-data-[state=open]:rotate-90" />
                    <span className="font-semibold">
                      {t('investment.programs.title', 'My code')}
                    </span>
                    {settled ? (
                      <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-muted px-1.5 text-2xs font-medium tabular-nums text-muted-foreground">
                        {visibleCount}
                      </span>
                    ) : null}
                    <span className="ml-1 hidden text-xs font-normal text-muted-foreground @3xl:inline">
                      {t('investment.programs.hint', 'Review the code and choose when it runs.')}
                    </span>
                  </span>
                </CollapsibleTrigger>
              </h3>
              {activeGroup && activeWorkspaceName ? (
                <Button
                  type="button"
                  size="toolbar"
                  variant="outline"
                  onClick={() => {
                    setCollapsedFor(undefined)
                    setAddingWorkspace({
                      workspace: activeGroup.workspace,
                      name: activeWorkspaceName
                    })
                  }}
                >
                  <Plus className="size-3.5" />
                  {t('investment.programs.add', 'Add code')}
                </Button>
              ) : null}
            </div>

            <CollapsibleContent>
              <div className="border-t border-border/60">
                {linked && link.id && !selected && !activeGroup?.failed ? (
                  <p
                    role="status"
                    className="px-(--rail-page-gutter) py-2 text-xs text-muted-foreground"
                  >
                    {t(
                      'investment.programs.missing',
                      'This program is no longer registered in this workspace.'
                    )}
                  </p>
                ) : null}
                {showEmptyRow ? (
                  <div className="flex flex-wrap items-center gap-2 px-(--rail-page-gutter) py-3.5 text-xs text-muted-foreground">
                    {activeWorkspaceName ? (
                      <span className="inline-flex min-w-0 items-center gap-1.5 rounded-md bg-muted/60 px-2 py-0.5 font-medium text-foreground">
                        <Folder className="size-3 shrink-0 text-muted-foreground" />
                        <span className="truncate">{activeWorkspaceName}</span>
                      </span>
                    ) : null}
                    <span>
                      {normalizedQuery
                        ? t('investment.programs.searchEmpty', 'No programs match your search.')
                        : t(
                            'investment.programs.empty',
                            'No programs registered in this workspace yet.'
                          )}
                    </span>
                  </div>
                ) : visibleGroups.length > 0 ? (
                  <div className="divide-y divide-border/60">
                    {visibleGroups.map(({ group, items }) => {
                      const isActiveScoped = activeWorkspaceKey === group.workspace
                      const workspaceName =
                        (isActiveScoped ? scope?.workspaceName : undefined) ??
                        programWorkspaceInfo(group.workspace)?.name ??
                        group.workspace
                      const showWorkspaceHeader =
                        !!group.workspace && (groups.length > 1 || !isActiveScoped)
                      return (
                        <div key={group.workspace} className="min-w-0 divide-y divide-border/60">
                          {showWorkspaceHeader ? (
                            <div className="flex items-center gap-1.5 bg-muted/30 px-(--rail-page-gutter) py-1.5 text-2xs font-medium text-muted-foreground">
                              <Folder className="size-3 shrink-0" />
                              <span className="truncate">{workspaceName}</span>
                            </div>
                          ) : null}
                          {group.failed ? (
                            <p
                              role="alert"
                              className="flex items-center gap-2 px-(--rail-page-gutter) py-3 text-xs text-destructive"
                            >
                              {t('investment.programs.linkFailed', 'Could not load programs.')}
                              {group.retry && (
                                <Button variant="outline" size="xs" onClick={group.retry}>
                                  {t('investment.programs.tryAgain', 'Try again')}
                                </Button>
                              )}
                            </p>
                          ) : null}
                          <ProgramTargetNames
                            selector={`id:${group.workspace}`}
                            programs={items ?? []}
                          >
                            {items?.map((p) => (
                              <LocalProgramRow
                                key={`${p.revision}:${isActiveScoped && selected === p}`}
                                p={p}
                                selected={isActiveScoped && selected === p}
                                workspace={group.workspace}
                                agent={agent}
                              />
                            ))}
                          </ProgramTargetNames>
                        </div>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            </CollapsibleContent>
          </Collapsible>
        </section>
      </SecuritySurface>
      <AddProgramDialog
        open={addingWorkspace !== null}
        onOpenChange={(open) => {
          if (!open) {
            setAddingWorkspace(null)
          }
        }}
        selector={addingWorkspace ? `id:${addingWorkspace.workspace}` : ''}
        workspaceName={addingWorkspace?.name}
      />
    </>
  )
}
