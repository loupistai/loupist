import { defineFixture } from '../../../component-fixtures/component-fixture'
import type { Program } from '../../../../../shared/rpc-contract/program-params'
import { SecuritySurface } from '../../ui/security-surface'
import { ProgramCommand, ProgramControls, ProgramStatus } from './ProgramControls'

const example: Program = {
  id: '107973c1-323f-4ab7-b58a-b5a62623f338',
  revision: '68eddfbd-4fcd-4d13-ac56-410c000eb740',
  name: 'Market data',
  mode: 'data',
  command: '/usr/bin/python3',
  args: ['-B', '-u', 'sync_futures_demo.py', '--watch'],
  kind: 'daemon',
  cwd: '.',
  status: 'running',
  mutable: false,
  canAutoStart: true,
  backgroundAvailable: true,
  file: 'sync_futures_demo.py'
}

function card(p: Program) {
  return (
    <SecuritySurface>
      <div className="space-y-3 rounded-xl border bg-card p-4 text-card-foreground">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <strong className="text-sm">{p.name}</strong>
          <ProgramStatus p={p} />
        </div>
        <ProgramCommand p={p} />
        <ProgramControls p={p} workspace="folder:demo" />
      </div>
    </SecuritySurface>
  )
}
export const running = defineFixture({ width: 710, render: () => card(example) })
export const draft = defineFixture({
  width: 342,
  render: () => card({ ...example, status: 'stopped' })
})
export const modified = defineFixture({
  width: 640,
  render: () => card({ ...example, status: 'modified' })
})
export const server = defineFixture({
  width: 390,
  render: () =>
    card({
      ...example,
      background: true,
      autoStart: true,
      connection: {
        location: 'server',
        name: 'Research feed',
        management: 'independent',
        writes: {
          btc: { chart: 'BTCUSDT', streamId: 'mark-1m', tf: '1m' },
          eth: { chart: 'ETHUSDT', streamId: 'mark-1m', tf: '1m' },
          hype: { chart: 'HYPEUSDT', streamId: 'mark-1m', tf: '1m' },
          account: { book: 'Demo', streamId: 'demo-account', marksOnly: false }
        }
      },
      connectionState: { status: 'disconnected', received: 1781413200000 }
    })
})
