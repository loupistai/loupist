import { useEffect, useRef, useState } from 'react'
import { ChevronRight, Folder, Link2, Plus, ShieldCheck, Terminal } from 'lucide-react'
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
  const openAddDialog = () => {
    if (!activeGroup || !activeWorkspaceName) {
      return
    }
    setCollapsedFor(undefined)
    setAddingWorkspace({
      workspace: activeGroup.workspace,
      name: activeWorkspaceName
    })
  }
  return (
    <>
      <SecuritySurface>
        <div className="px-(--rail-page-gutter) pt-5 pb-2">
          <section
            ref={section}
            data-local-programs=""
            className="@container overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-xs"
          >
            <Collapsible
              open={open}
              onOpenChange={(next) => setCollapsedFor(next ? undefined : context)}
            >
              <div className="flex flex-wrap items-center justify-between gap-3 px-2 py-1.5 pr-4">
                <CollapsibleTrigger variant="summary" className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none group-data-[state=open]:rotate-90" />
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/80 text-foreground/80">
                      <Terminal className="size-3.5" aria-hidden />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-semibold text-foreground">
                          {t('investment.programs.title', 'My code')}
                        </h3>
                        {settled ? (
                          <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-muted px-1.5 text-2xs font-medium tabular-nums text-muted-foreground">
                            {visibleCount}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-xs font-normal text-muted-foreground">
                        {t(
                          'investment.programs.subtitle',
                          'Personal scripts and local tools that run directly on your computer — separate from Bots and AI schedules.'
                        )}
                      </p>
                    </div>
                  </div>
                </CollapsibleTrigger>
                {activeGroup && activeWorkspaceName ? (
                  <Button
                    type="button"
                    size="toolbar"
                    variant="outline"
                    className="shrink-0"
                    onClick={openAddDialog}
                  >
                    <Plus className="size-3.5" />
                    {t('investment.programs.add', 'Add code')}
                  </Button>
                ) : null}
              </div>

              <CollapsibleContent>
                <div className="border-t border-border/60">
                  {linked && link.id && !selected && !activeGroup?.failed ? (
                    <p role="status" className="px-4 py-2.5 text-xs text-muted-foreground">
                      {t(
                        'investment.programs.missing',
                        'This program is no longer registered in this workspace.'
                      )}
                    </p>
                  ) : null}
                  {showEmptyRow ? (
                    normalizedQuery ? (
                      <div className="flex flex-wrap items-center gap-2 px-4 py-5 text-xs text-muted-foreground">
                        <span>
                          {t('investment.programs.searchEmpty', 'No programs match your search.')}
                        </span>
                      </div>
                    ) : (
                      <div className="space-y-4 px-5 py-6">
                        <div className="flex flex-col justify-between gap-3 @2xl:flex-row @2xl:items-center">
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="text-sm font-medium text-foreground">
                                {t(
                                  'investment.programs.emptyHeading',
                                  'No local scripts in this workspace yet'
                                )}
                              </p>
                              {activeWorkspaceName ? (
                                <span className="inline-flex min-w-0 items-center gap-1 rounded-md bg-muted/70 px-2 py-0.5 text-2xs font-medium text-foreground">
                                  <Folder className="size-3 shrink-0 text-muted-foreground" />
                                  <span className="truncate">{activeWorkspaceName}</span>
                                </span>
                              ) : null}
                            </div>
                            <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground break-keep">
                              {t(
                                'investment.programs.emptyBody',
                                'Register Python, Node, or shell scripts to collect custom market feeds, sync portfolio holdings, or run scheduled screeners.'
                              )}
                            </p>
                          </div>
                          {activeGroup && activeWorkspaceName ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="shrink-0 self-start @2xl:self-center"
                              onClick={openAddDialog}
                            >
                              <Plus className="size-3.5" />
                              {t('investment.programs.addScript', 'Add local script')}
                            </Button>
                          ) : null}
                        </div>

                        <div className="grid grid-cols-1 gap-2.5 @2xl:grid-cols-3">
                          <div className="flex items-start gap-2.5 rounded-lg border border-border/60 bg-muted/30 p-3">
                            <Terminal
                              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                              aria-hidden
                            />
                            <div className="min-w-0 space-y-0.5">
                              <p className="text-xs font-medium text-foreground">
                                {t(
                                  'investment.programs.highlightLocalTitle',
                                  'Runs locally, not a Bot'
                                )}
                              </p>
                              <p className="text-2xs leading-relaxed text-muted-foreground">
                                {t(
                                  'investment.programs.highlightLocalDesc',
                                  'Direct execution on your machine with full control and live output logs.'
                                )}
                              </p>
                            </div>
                          </div>
                          <div className="flex items-start gap-2.5 rounded-lg border border-border/60 bg-muted/30 p-3">
                            <ShieldCheck
                              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                              aria-hidden
                            />
                            <div className="min-w-0 space-y-0.5">
                              <p className="text-xs font-medium text-foreground">
                                {t(
                                  'investment.programs.highlightVerifyTitle',
                                  'Verified before auto-start'
                                )}
                              </p>
                              <p className="text-2xs leading-relaxed text-muted-foreground">
                                {t(
                                  'investment.programs.highlightVerifyDesc',
                                  'Approved script files are checked for changes before running automatically.'
                                )}
                              </p>
                            </div>
                          </div>
                          <div className="flex items-start gap-2.5 rounded-lg border border-border/60 bg-muted/30 p-3">
                            <Link2
                              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                              aria-hidden
                            />
                            <div className="min-w-0 space-y-0.5">
                              <p className="text-xs font-medium text-foreground">
                                {t(
                                  'investment.programs.highlightLinksTitle',
                                  'Links to Charts & Portfolio'
                                )}
                              </p>
                              <p className="text-2xs leading-relaxed text-muted-foreground">
                                {t(
                                  'investment.programs.highlightLinksDesc',
                                  'Attach scripts as quick shortcuts on specific charts or portfolios.'
                                )}
                              </p>
                            </div>
                          </div>
                        </div>
                      </div>
                    )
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
                              <div className="flex items-center gap-1.5 bg-muted/30 px-4 py-1.5 text-2xs font-medium text-muted-foreground">
                                <Folder className="size-3 shrink-0" />
                                <span className="truncate">{workspaceName}</span>
                              </div>
                            ) : null}
                            {group.failed ? (
                              <p
                                role="alert"
                                className="flex items-center gap-2 px-4 py-3 text-xs text-destructive"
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
        </div>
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
