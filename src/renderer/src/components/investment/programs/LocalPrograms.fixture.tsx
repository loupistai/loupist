import { defineFixture } from '../../../component-fixtures/component-fixture'
import type { Program } from '../../../../../shared/rpc-contract/program-params'
import type { Context } from '../investment-context'
import { ChatProgramCard } from './ChatProgramCard'
import { LocalPrograms } from './LocalPrograms'
import { ProgramTargetNames } from './ProgramTargets'

const WORKSPACE = 'folder:demo-trading'
const WORKSPACE_NAME = 'trading'

const scope: Context = {
  viewer: '["local"]',
  workspace: WORKSPACE,
  host: 'local',
  hostName: 'This computer',
  kind: 'project',
  owner: '["folder","demo-trading"]',
  title: WORKSPACE_NAME,
  workspaceName: WORKSPACE_NAME
}

const krxStocks = [
  ['005930', '01 삼성전자 · 005930'],
  ['000660', '02 SK하이닉스 · 000660'],
  ['402340', '03 SK스퀘어 · 402340'],
  ['005380', '04 현대차 · 005380'],
  ['373220', '05 LG에너지솔루션 · 373220'],
  ['207940', '06 삼성바이오로직스 · 207940'],
  ['000270', '07 기아 · 000270'],
  ['105560', '08 KB금융 · 105560'],
  ['068270', '09 셀트리온 · 068270'],
  ['035420', '10 NAVER · 035420']
] as const

const tenTargets = krxStocks.map(([ticker]) => ({
  kind: 'chart' as const,
  id: `krx-${ticker}-1m`
}))

const runningTenLinkProgram: Program = {
  id: 'kis-top10-krx-1m',
  revision: 'rev-kis-1',
  name: 'KIS 관심자산 시총 상위 10 · KRX 실시간 1분봉',
  mode: 'data',
  command: '/Users/demo/trading/.kis-live-env/bin/python',
  args: ['-B', '-u', 'kis_top10_v2.py'],
  kind: 'daemon',
  cwd: '.',
  status: 'running',
  mutable: false,
  canAutoStart: true,
  autoStart: true,
  backgroundAvailable: true,
  background: true,
  file: 'kis_top10_v2.py',
  targets: tenTargets,
  last: {
    started: Date.UTC(2026, 11, 24, 3, 53, 0),
    log: ''
  }
}

const modifiedProgram: Program = {
  id: 'quote-collector',
  revision: 'rev-quote-2',
  name: 'KRX & TSE Quote Collector',
  mode: 'data',
  command: '/usr/bin/python3',
  args: ['-B', '-u', 'scripts/krx_quote_collector.py'],
  kind: 'scheduled',
  schedule: '*/5 * * * *',
  cwd: '.',
  status: 'modified',
  mutable: false,
  canAutoStart: true,
  autoStart: true,
  backgroundAvailable: true,
  file: 'scripts/krx_quote_collector.py',
  targets: tenTargets.slice(0, 2),
  next: Date.UTC(2026, 11, 25, 9, 5, 0),
  last: {
    started: Date.UTC(2026, 11, 25, 9, 0, 0),
    ended: Date.UTC(2026, 11, 25, 9, 0, 4),
    exitCode: 0,
    log: ''
  }
}

function stubProgramsAndTargets(): void {
  const assets: unknown = window.api.assets
  Reflect.set(window.api, 'assets', {
    ...(typeof assets === 'object' ? assets : {}),
    chart: async () => ({
      summaries: krxStocks.map(([ticker, name]) => ({
        id: `krx-${ticker}-1m`,
        name,
        symbol: ticker
      }))
    })
  })
  const loupist: unknown = window.api.loupist
  Reflect.set(window.api, 'loupist', {
    ...(typeof loupist === 'object' ? loupist : {}),
    portfolio: async () => ({
      books: [],
      deletedBooks: [],
      pending: [],
      cursor: 0
    }),
    programListings: async () =>
      krxStocks.map(([ticker, name]) => ({
        chartId: `krx-${ticker}-1m`,
        asset: {
          name,
          ticker,
          market: 'KRX',
          currency: 'KRW'
        }
      })),
    programs: async (req: { program: string }) => {
      if (req.program === 'logs') {
        return [
          {
            ...runningTenLinkProgram,
            last: {
              ...runningTenLinkProgram.last!,
              log: '2026-12-24T03:53:01Z info connected KIS websocket (10 symbols)\n2026-12-24T03:54:00Z info flushed 10 1m bars'
            }
          }
        ]
      }
      return [runningTenLinkProgram, modifiedProgram]
    },
    botRules: async () => ({ rules: [], bots: [] }),
    subscribe: () => () => {}
  })
}

export const runningExpandedTenLinks = defineFixture({
  width: 1120,
  setup: stubProgramsAndTargets,
  render: () => (
    <div className="bg-background py-4">
      <LocalPrograms
        scope={scope}
        link={{ workspace: WORKSPACE, id: runningTenLinkProgram.id }}
        groups={[{ workspace: WORKSPACE, items: [runningTenLinkProgram], failed: false }]}
        agent="claude"
        query=""
      />
    </div>
  ),
  interact: async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
})

export const listWithModified = defineFixture({
  width: 1120,
  setup: stubProgramsAndTargets,
  render: () => (
    <div className="bg-background py-4">
      <LocalPrograms
        scope={scope}
        link={{ workspace: WORKSPACE, id: modifiedProgram.id }}
        groups={[
          { workspace: WORKSPACE, items: [runningTenLinkProgram, modifiedProgram], failed: false }
        ]}
        agent="claude"
        query=""
      />
    </div>
  ),
  interact: async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
})

export const expandedDrawers = defineFixture({
  width: 1120,
  setup: stubProgramsAndTargets,
  render: () => (
    <div className="bg-background py-4">
      <LocalPrograms
        scope={scope}
        link={{ workspace: WORKSPACE, id: runningTenLinkProgram.id }}
        groups={[{ workspace: WORKSPACE, items: [runningTenLinkProgram], failed: false }]}
        agent="claude"
        query=""
      />
    </div>
  ),
  interact: async (frame) => {
    await new Promise((resolve) => setTimeout(resolve, 150))
    const article = frame.querySelector('article')
    if (!article) {
      return
    }
    const triggers = [...article.querySelectorAll('button[data-slot="collapsible-trigger"]')].slice(
      1
    )
    for (const trigger of triggers) {
      if (
        trigger instanceof HTMLButtonElement &&
        trigger.getAttribute('aria-expanded') === 'false'
      ) {
        trigger.click()
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
})

export const chatProgramCards = defineFixture({
  width: 720,
  setup: stubProgramsAndTargets,
  render: () => (
    <div className="space-y-3 bg-background p-4">
      <ProgramTargetNames
        selector={`id:${WORKSPACE}`}
        programs={[runningTenLinkProgram, modifiedProgram]}
      >
        <ChatProgramCard
          p={runningTenLinkProgram}
          workspace={WORKSPACE}
          workspaceName={WORKSPACE_NAME}
        />
        <ChatProgramCard p={modifiedProgram} workspace={WORKSPACE} workspaceName={WORKSPACE_NAME} />
      </ProgramTargetNames>
    </div>
  ),
  interact: async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
})
