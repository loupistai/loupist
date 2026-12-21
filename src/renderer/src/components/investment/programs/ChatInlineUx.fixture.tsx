import { defineFixture } from '../../../component-fixtures/component-fixture'
import type { Program } from '../../../../../shared/rpc-contract/program-params'
import { makeAutomation, makeRun } from '../../automations/automations-page-fixtures'
import type { Context } from '../investment-context'
import { ChatAutomationCard } from './ChatAutomationCard'
import { ChatProgramCard } from './ChatProgramCard'
import { ProgramDrawerBody } from './ProgramDrawerBody'
import { AutomationDrawerBody } from './AutomationDrawerBody'
import { Sheet, SheetContent, SheetDescription } from '../../ui/sheet'
import * as VisuallyHidden from 'radix-ui/visually-hidden'

const program: Program = {
  id: '107973c1-323f-4ab7-b58a-b5a62623f338',
  revision: '68eddfbd-4fcd-4d13-ac56-410c000eb740',
  name: 'Quote collector',
  mode: 'data',
  command: '/usr/bin/python3',
  args: ['-B', '-u', 'collector.py', '--symbols', 'AAPL,MSFT'],
  kind: 'daemon',
  cwd: '.',
  status: 'modified',
  mutable: false,
  canAutoStart: true,
  backgroundAvailable: true,
  file: 'collector.py',
  last: {
    started: Date.now() - 180_000,
    ended: Date.now() - 30_000,
    exitCode: 1,
    log: ''
  }
}

const sampleLog = [
  '2026-12-21T05:01:02Z info  starting quote collector (symbols=AAPL,MSFT)',
  '2026-12-21T05:01:03Z info  connected to public feed',
  '2026-12-21T05:01:08Z warn  rate limit reached, backing off 2s',
  '2026-12-21T05:01:10Z error ValueError: malformed timestamp in bar payload',
  '  File "collector.py", line 84, in parse_bar',
  '    return datetime.fromisoformat(raw)'
].join('\n')

const scope: Context = {
  viewer: '["local"]',
  workspace: 'folder:demo-research',
  host: 'local',
  hostName: 'This computer',
  kind: 'project',
  owner: '["folder","demo-research"]',
  title: 'Research Desk',
  workspaceName: 'Research Desk'
}

const automation = makeAutomation({
  id: 'auto-morning-brief',
  name: 'Morning brief',
  workspaceId: 'folder:demo-research',
  prompt:
    'Summarize overnight earnings notes and watchlist price moves with exact source timestamps.',
  agentId: 'claude',
  dtstart: Date.now() - 86_400_000,
  rrule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=30',
  nextRunAt: Date.now() + 3_600_000 * 6,
  enabled: true
})

const recentRuns = [
  makeRun({
    id: 'run-1',
    automationId: automation.id,
    title: 'Morning brief · Dec 21',
    status: 'dispatch_failed',
    error: 'Authentication expired. Sign in again to continue.',
    scheduledFor: Date.now() - 15 * 60_000,
    createdAt: Date.now() - 15 * 60_000
  }),
  makeRun({
    id: 'run-2',
    automationId: automation.id,
    title: 'Morning brief · Dec 20',
    status: 'completed',
    scheduledFor: Date.now() - 24 * 3_600_000,
    createdAt: Date.now() - 24 * 3_600_000
  }),
  makeRun({
    id: 'run-3',
    automationId: automation.id,
    title: 'Morning brief · Dec 19',
    status: 'completed',
    scheduledFor: Date.now() - 48 * 3_600_000,
    createdAt: Date.now() - 48 * 3_600_000
  })
]

function stubProgramLogs(): void {
  const loupist: unknown = window.api.loupist
  Reflect.set(window.api, 'loupist', {
    ...(typeof loupist === 'object' ? loupist : {}),
    programs: async (req: { program: string }) => {
      if (req.program === 'logs') {
        return [{ ...program, last: { ...program.last!, log: sampleLog } }]
      }
      return [program]
    },
    programListings: async () => [],
    programWorkspaces: async () => ['folder:demo-research'],
    subscribe: () => () => {}
  })
}

function stubAutomationHost(): void {
  const runtime: unknown = window.api.runtime
  Reflect.set(window.api, 'runtime', {
    ...(typeof runtime === 'object' ? runtime : {}),
    call: async ({ method, params }: { method: string; params?: Record<string, unknown> }) => {
      if (method === 'automation.show') {
        return { ok: true, result: { automation } }
      }
      if (method === 'automation.runs') {
        const limit = typeof params?.limit === 'number' ? params.limit : recentRuns.length
        return { ok: true, result: { runs: recentRuns.slice(0, limit) } }
      }
      if (method === 'automation.update') {
        return { ok: true, result: { automation: { ...automation, enabled: !automation.enabled } } }
      }
      if (method === 'automation.runNow') {
        return { ok: true, result: { run: recentRuns[0] } }
      }
      return { ok: false, error: { code: 'runtime_error', message: 'not in fixture' } }
    }
  })
}

function SimulatedChatPane({ children }: { children?: React.ReactNode }): React.JSX.Element {
  return (
    <div className="min-h-[540px] flex-1 space-y-3 bg-background p-6 text-sm text-foreground">
      <div className="max-w-xl rounded-xl border border-border bg-muted/40 px-3.5 py-2.5">
        Check why the quote collector stopped and pause the morning brief if it needs a fresh
        sign-in.
      </div>
      <div className="max-w-xl space-y-2">
        <p>
          I updated <code className="font-mono text-xs">collector.py</code> to handle ISO
          timestamps. Review and approve the restart on{' '}
          <a href="#loupist:programs/107973c1-323f-4ab7-b58a-b5a62623f338" className="underline">
            Quote collector
          </a>
          , or inspect{' '}
          <a href="#loupist:automations/auto-morning-brief" className="underline">
            Morning brief
          </a>
          .
        </p>
        {children}
      </div>
    </div>
  )
}

function DrawerShell({
  kind,
  width
}: {
  kind: 'program' | 'automation'
  width: number
}): React.JSX.Element {
  return (
    <div style={{ width, height: 600 }} className="relative flex overflow-hidden bg-background">
      <SimulatedChatPane />
      <Sheet open onOpenChange={() => {}}>
        <SheetContent
          side="right"
          showCloseButton={false}
          overlayTone="subtle"
          className="w-[min(32rem,calc(100vw-1rem))] max-w-none sm:max-w-[32rem]"
        >
          <VisuallyHidden.Root asChild>
            <SheetDescription>Drawer fixture</SheetDescription>
          </VisuallyHidden.Root>
          {kind === 'program' ? (
            <ProgramDrawerBody
              target={{
                kind: 'program',
                workspace: scope.workspace,
                programId: program.id,
                workspaceName: scope.workspaceName
              }}
              initialProgram={program}
              onClose={() => {}}
            />
          ) : (
            <AutomationDrawerBody
              target={{
                kind: 'automation',
                automationId: automation.id,
                hostId: 'local',
                workspaceName: scope.workspaceName,
                scope
              }}
              onClose={() => {}}
            />
          )}
        </SheetContent>
      </Sheet>
    </div>
  )
}

export const programCardLogsWide = defineFixture({
  width: 700,
  setup: stubProgramLogs,
  render: () => (
    <div className="bg-background p-4">
      <ChatProgramCard
        p={program}
        workspace={scope.workspace}
        workspaceName={scope.workspaceName}
        defaultLogsOpen
      />
    </div>
  ),
  interact: async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
})

export const programCardLogsNarrow = defineFixture({
  width: 380,
  setup: stubProgramLogs,
  render: () => (
    <div className="bg-background p-3">
      <ChatProgramCard
        p={program}
        workspace={scope.workspace}
        workspaceName={scope.workspaceName}
        defaultLogsOpen
      />
    </div>
  ),
  interact: async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
})

export const automationCardWide = defineFixture({
  width: 700,
  setup: stubAutomationHost,
  render: () => (
    <div className="bg-background p-4">
      <ChatAutomationCard automationId={automation.id} scope={scope} environmentId={null} />
    </div>
  ),
  interact: async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
})

export const automationCardNarrow = defineFixture({
  width: 380,
  setup: stubAutomationHost,
  render: () => (
    <div className="bg-background p-3">
      <ChatAutomationCard automationId={automation.id} scope={scope} environmentId={null} />
    </div>
  ),
  interact: async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
})

export const programDrawerWide = defineFixture({
  width: 1100,
  setup: stubProgramLogs,
  render: () => <DrawerShell kind="program" width={1100} />,
  interact: async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
})

export const programDrawerNarrow = defineFixture({
  width: 760,
  setup: stubProgramLogs,
  render: () => <DrawerShell kind="program" width={760} />,
  interact: async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
})

export const automationDrawerWide = defineFixture({
  width: 1100,
  setup: stubAutomationHost,
  render: () => <DrawerShell kind="automation" width={1100} />,
  interact: async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
})

export const automationDrawerNarrow = defineFixture({
  width: 760,
  setup: stubAutomationHost,
  render: () => <DrawerShell kind="automation" width={760} />,
  interact: async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
})
