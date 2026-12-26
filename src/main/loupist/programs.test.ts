import { workerPaths } from './test-workers.test-fixture'
import { lifecycle } from '../core-desktop/lifecycle-coordinator'
import { mkdtemp, readFile, rm, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterAll, expect, it, vi } from 'vitest'
import { localPrograms } from './programs'
import { linkedProgramAllowed } from './program-view'
import { mayBeRunning } from './program-recovery'
import { admitWork, sealWrites } from './write-barrier'
import type { Approve } from './program-controls'
import { programWriters } from './program-data'
import { portfolio } from './portfolio/books'
import { profileStorage, retireStorage } from './storage/client'
import { workerDirectory } from './worker-directory.test-fixture'

const root = workerDirectory('loupist-resume-')
const current = () => true
const selector = 'id:folder:resume'
const definition = {
  name: 'counter',
  command: process.execPath,
  args: ['count.cjs'],
  kind: 'daemon' as const,
  cwd: '.'
}
const source = "require('node:fs').appendFileSync('count','x');setInterval(()=>{},1000)"
afterAll(() => rm(root, { recursive: true, force: true }))

async function setup(approve: Approve = async () => true, login = async () => {}) {
  const cwd = await mkdtemp(join(root, 'profile-'))
  const file = join(cwd, 'count.cjs')
  await writeFile(file, source)
  const owner = { cwd, workspace: selector, scope: 'a'.repeat(64), current }
  const storage = () =>
    profileStorage(cwd, () => new Worker(workerPaths.storage, { workerData: { directory: cwd } }))
  const open = () =>
    localPrograms(storage(), () => {}, approve, {
      available: current,
      login,
      backgroundOnly: () => false
    })
  let jobs = open()
  const [row] = await jobs.request(owner, { program: 'register', selector, definition })
  const { id, revision } = row
  const control = { selector, id, revision }
  const close = async () => {
    await jobs.close()
    await retireStorage(cwd)
  }
  return {
    control,
    owner,
    file,
    storage,
    close,
    restart: async () => {
      await close()
      jobs = open()
      await jobs.restore(owner)
    },
    read: async () => (await jobs.request(owner, { program: 'show', selector, id }))[0],
    count: () => readFile(join(cwd, 'count'), 'utf8'),
    get jobs() {
      return jobs
    }
  }
}

it('removes only a stopped linked draft at its current revision', async () => {
  const s = await setup()
  try {
    const { id, revision: expectedRevision } = s.control
    const remove = { program: 'remove' as const, selector: 'id:@source', id, expectedRevision }
    expect(linkedProgramAllowed(remove, false)).toBe(false)
    expect(linkedProgramAllowed(remove, true)).toBe(true)
    await expect(
      s.jobs.request(s.owner, { ...remove, expectedRevision: 'old' }, true)
    ).rejects.toThrow('stale')
    await s.jobs.request(s.owner, remove, true)
    expect(await s.jobs.request(s.owner, { program: 'list', selector })).toEqual([])
  } finally {
    await s.close()
  }
})

it('retires a live daemon without revoking approval and restores it after abort or relaunch', async () => {
  const s = await setup()
  const read = async () => {
    const row = await s.storage().read({ family: 'programs', scope: s.owner.scope }, current)
    return JSON.parse(row.body!.toString()).items[0]
  }
  try {
    await s.jobs.control(s.owner, { ...s.control, program: 'enable-background' }, current)
    await vi.waitFor(async () => expect(await s.count()).toBe('x'))
    for (const abort of [true, false]) {
      const { processId, approvedDigest } = await read()
      expect(mayBeRunning(processId)).toBe(true)
      expect(s.jobs.impacts()).toEqual([])
      const programs = s.jobs.prepareUpdate()
      await programs.stop()
      const resume = await sealWrites()
      try {
        expect(mayBeRunning(processId)).toBe(false)
        await expect(admitWork(read)).rejects.toThrow('restart')
      } finally {
        resume()
      }
      expect(await read()).toMatchObject({ status: 'stopped', background: true, approvedDigest })
      expect((await read()).processId).toBeUndefined()
      await (abort ? programs.resume() : s.restart())
      await vi.waitFor(async () => expect(await s.count()).toBe(abort ? 'xx' : 'xxx'))
      expect(await s.read()).toMatchObject({ status: 'running', autoStart: true, paused: false })
    }
  } finally {
    await s.close()
  }
})

it('preserves a running approval on a label and link edit and keeps an explicit pause across two restores', async () => {
  const s = await setup()
  try {
    const [started] = await s.jobs.control(
      s.owner,
      { ...s.control, program: 'enable-background' },
      current
    )
    expect(await s.storage().programWorkspaces(current, true)).toEqual([selector])
    await vi.waitFor(async () => expect(await s.count()).toBe('x'), { timeout: 5000 })
    const [linked] = await s.jobs.request(s.owner, {
      selector,
      id: started.id,
      program: 'edit',
      expectedRevision: started.revision,
      changes: {
        ...definition,
        mode: 'data',
        targets: [{ kind: 'chart', id: 'daily' }]
      }
    })
    await s.jobs.enterBackground()
    expect(await s.read()).toMatchObject({
      status: 'running',
      mode: 'data',
      autoStart: true,
      last: { started: started.last!.started }
    })
    await s.jobs.control(
      s.owner,
      { ...s.control, revision: linked.revision, program: 'stop' },
      current
    )
    await s.restart()
    await s.restart()
    expect(await s.read()).toMatchObject({ paused: true, status: 'stopped' })
    expect(await s.count()).toBe('x')
    expect(await s.storage().programWorkspaces(current, true)).toEqual([])
  } finally {
    await s.close()
  }
})

it('does not let a late approval override a stop saved without a child', async () => {
  const entered = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<boolean>()
  const s = await setup(() => {
    entered.resolve()
    return reply.promise
  })
  try {
    const pending = s.jobs.control(s.owner, { ...s.control, program: 'start-and-enable' }, current)
    await entered.promise
    expect(lifecycle.inspect('manual-update')).toMatchObject([
      { severity: 'confirm-interrupt', code: 'approval' }
    ])
    await s.jobs.control(s.owner, { ...s.control, program: 'stop' }, current)
    reply.resolve(true)
    await expect(pending).rejects.toThrow('stale')
    expect(lifecycle.inspect('manual-update')).toEqual([])
    await s.restart()
    expect(await s.read()).toMatchObject({ autoStart: false, status: 'stopped' })
    expect((await s.read()).last).toBeUndefined()
  } finally {
    reply.resolve(false)
    await s.close()
  }
})

it('holds approval while a volume is unavailable and rechecks the bytes before resuming', async () => {
  const s = await setup()
  try {
    await s.jobs.control(s.owner, { ...s.control, program: 'enable-auto-start' }, current)
    await rename(s.file, `${s.file}.moved`)
    await s.restart()
    expect(await s.read()).toMatchObject({ autoStart: true, recovery: 'unavailable' })
    await writeFile(s.file, `${source} `)
    const retry = (await s.read()).next
    expect(retry).toBeDefined()
    await s.jobs.tick(retry)
    expect(await s.read()).toMatchObject({ autoStart: false, status: 'modified' })
    expect((await s.read()).last).toBeUndefined()
  } finally {
    await s.close()
  }
})

it('accepts a managed server stop acknowledgement with null adapter timestamps', async () => {
  const s = await setup()
  try {
    await writeFile(
      s.file,
      `
      const { LOUPIST_PROGRAM_ACTION:action, LOUPIST_PROGRAM_ID:id } = process.env
      const status = action === 'stop' ? 'stopped' : 'connected'
      console.log('LOUPIST_STATUS '+JSON.stringify({id,status,observed:null,applied:null}))
      if (status === 'connected') setInterval(()=>{},1000)
    `
    )
    const [linked] = await s.jobs.request(s.owner, {
      program: 'edit',
      id: s.control.id,
      selector,
      expectedRevision: s.control.revision,
      changes: { connection: { location: 'server', management: 'managed', name: 'Synthetic' } }
    })
    const control = { ...s.control, revision: linked.revision }
    const [started] = await s.jobs.control(s.owner, { ...control, program: 'start' }, current)
    expect(started.remoteSession).toBeTruthy()
    await s.jobs.control(s.owner, { ...control, program: 'stop' }, current)
    await s.restart()
    const saved = await s.read()
    expect(saved.connectionState?.status).toBe('stopped')
    expect(saved.remoteSession).toBeUndefined()
    expect(saved.recovery).toBeUndefined()
  } finally {
    await s.close()
  }
})

it('reattaches to one managed server session and never repeats a stop with a missing reply', async () => {
  const s = await setup()
  try {
    await writeFile(
      s.file,
      `
      const { LOUPIST_PROGRAM_ACTION:action, LOUPIST_PROGRAM_ID:id } = process.env
      require('node:fs').appendFileSync('count',action+' '+id+'\\n')
      if (action!=='stop') {
        console.log('LOUPIST_STATUS '+JSON.stringify({id,status:'connected'}))
        setInterval(()=>{},1000)
      }
    `
    )
    const [linked] = await s.jobs.request(s.owner, {
      program: 'edit',
      id: s.control.id,
      selector,
      expectedRevision: s.control.revision,
      changes: { connection: { location: 'server', management: 'managed', name: 'Synthetic' } }
    })
    const control = { ...s.control, revision: linked.revision }
    const [started] = await s.jobs.control(
      s.owner,
      { ...control, program: 'start-and-enable' },
      current
    )
    const id = started.remoteSession
    expect(id).toBeTruthy()
    const connected = () =>
      vi.waitFor(async () => expect((await s.read()).connectionState?.status).toBe('connected'), {
        timeout: 5000
      })
    await connected()
    await s.restart()
    await connected()
    const [held] = await s.jobs.control(s.owner, { ...control, program: 'stop' }, current)
    expect(held.recovery).toBe('unconfirmed')
    await s.restart()
    await s.restart()
    expect(await s.count()).toBe(`start ${id}\nattach ${id}\nstop ${id}\n`)
    expect((await s.read()).recovery).toBe('unconfirmed')
    await s.jobs.control(
      s.owner,
      { ...control, revision: held.revision, program: 'start' },
      current
    )
    await connected()
    expect(await s.read()).toMatchObject({ paused: true, recovery: 'unconfirmed' })
    await s.jobs.control(
      s.owner,
      { ...control, revision: held.revision, program: 'disconnect' },
      current
    )
    await s.restart()
    expect(await s.count()).toBe(`start ${id}\nattach ${id}\nstop ${id}\nattach ${id}\n`)
  } finally {
    await s.close()
  }
})

it('keeps an unresolved launch marker across edits, removal and relaunch', async () => {
  const s = await setup()
  try {
    const row = { family: 'programs' as const, scope: s.owner.scope }
    const db = s.storage()
    const record = await db.read(row, current)
    const saved = JSON.parse(record.body!.toString())
    saved.items[0].processId = 0
    await db.write(row, record.version, Buffer.from(JSON.stringify(saved)), current)
    await s.restart()
    const expected = { selector, id: s.control.id, expectedRevision: s.control.revision }
    await expect(
      s.jobs.request(s.owner, { ...expected, program: 'edit', changes: { args: ['other.cjs'] } })
    ).rejects.toThrow('unconfirmed')
    await expect(s.jobs.request(s.owner, { ...expected, program: 'remove' })).rejects.toThrow(
      'unconfirmed'
    )
    await expect(
      s.jobs.control(s.owner, { ...s.control, program: 'start' }, current)
    ).rejects.toThrow('unconfirmed')
    expect(await s.read()).toMatchObject({ recovery: 'unconfirmed', pendingLaunch: true })
    await s.jobs.control(s.owner, { ...s.control, program: 'confirm-stopped' }, current)
    await s.restart()
    expect(await s.read()).toMatchObject({
      pendingLaunch: false,
      status: 'stopped',
      autoStart: false
    })
    expect((await s.read()).last).toBeUndefined()
  } finally {
    await s.close()
  }
})

it('drains admitted adapter writes only to the approved account even if another book is linked', async () => {
  let approvals = 0
  const admitted = Promise.withResolvers<void>()
  const commit = Promise.withResolvers<void>()
  const s = await setup(async () => {
    approvals++
    return true
  })
  try {
    const stream = programWriters(async (_scope, req, valid) => {
      admitted.resolve()
      await commit.promise
      return portfolio(
        s.storage(),
        'project',
        req,
        { current: valid, signal: new AbortController().signal },
        () => {}
      )
    })
    const owner = {
      ...s.owner,
      writes: stream({ ...s.owner, project: 'project', instance: undefined })
    }
    const writes = { account: { book: 'demo', streamId: 'demo-data', marksOnly: false } }
    await writeFile(
      s.file,
      `
      const {appendFileSync}=require('node:fs')
      const input=require('node:readline').createInterface({input:process.stdin})
      input.on('line',s=>appendFileSync('count',JSON.parse(s).status+' '))
      process.stdout.write(Buffer.concat([Buffer.from('LOUPIST_DATA {"target":"account","frame":{"book":"'),Buffer.of(255),Buffer.from('"}}\\n')]))
      for(const book of ['other','demo']) {
        const frame={schema:'portfolio.v1',book,kind:'snapshot',complete:true,stream:'demo-data',seq:1,baseRevision:0,observedUs:10,holdings:[{positionId:'BTC',name:'BTC',unit:'coin',quantity:{value:'1',scale:0}}]}
        console.log('LOUPIST_DATA '+JSON.stringify({target:'account',frame}))
      }
    `
    )
    const [draft] = await s.jobs.request(owner, {
      program: 'edit',
      id: s.control.id,
      selector,
      expectedRevision: s.control.revision,
      changes: {
        targets: [{ kind: 'portfolio', id: 'other' }],
        connection: { name: 'Demo', location: 'local', management: 'independent', writes }
      }
    })
    await s.jobs.control(
      owner,
      { ...s.control, revision: draft.revision, program: 'start' },
      current
    )
    await admitted.promise
    const draining = sealWrites()
    commit.resolve()
    const resume = await draining
    resume()
    await vi.waitFor(async () => expect(await s.count()).toBe('rejected unconfirmed committed '), {
      timeout: 5000
    })
    expect(approvals).toBe(1)
    expect(() => owner.writes(writes, current)).toThrow('writer_busy')
    const stored = await portfolio(
      s.storage(),
      'project',
      { selector, action: 'list', requestId: 'read' },
      { current, signal: new AbortController().signal },
      () => {}
    )
    expect(stored).toMatchObject({ books: [{ book: 'demo', seq: 1 }] })
    await s.jobs.control(
      owner,
      { ...s.control, revision: draft.revision, program: 'stop' },
      current
    )
    await owner.writes(writes, current).close()
  } finally {
    commit.resolve()
    await s.close()
  }
})

it.each(['close', 'tick'])(
  'records a confirmed child exit on %s after workspace access ends',
  async (action) => {
    const s = await setup()
    let attached = true
    const owner = { ...s.owner, current: () => attached }
    const readRow = async () => {
      const { body } = await s.storage().read({ family: 'programs', scope: owner.scope }, current)
      return JSON.parse(body!.toString()).items[0]
    }
    try {
      await s.jobs.control(owner, { ...s.control, program: 'start-and-enable' }, current)
      expect((await readRow()).processId).toBeGreaterThan(0)
      attached = false
      if (action === 'tick') {
        await s.jobs.tick()
      }
      await s.close()
      const saved = await readRow()
      expect(saved.processId).toBeUndefined()
      expect(saved.last.ended).toBeGreaterThanOrEqual(saved.last.started)
      expect(saved.approvedDigest).toBeTruthy()
    } finally {
      await s.close()
    }
  }
)

it('runs a paused schedule once without requiring login access or resuming it on restart', async () => {
  let loginAvailable = true
  const s = await setup(undefined, async () => {
    if (!loginAvailable) {
      throw new Error('login unavailable')
    }
  })
  try {
    await writeFile(s.file, "require('node:fs').appendFileSync('count','x')")
    const [scheduled] = await s.jobs.request(s.owner, {
      program: 'edit',
      selector,
      id: s.control.id,
      expectedRevision: s.control.revision,
      changes: { kind: 'scheduled', schedule: '1h' }
    })
    const control = { ...s.control, revision: scheduled.revision }
    await s.jobs.control(s.owner, { ...control, program: 'enable-background' }, current)
    const [paused] = await s.jobs.control(s.owner, { ...control, program: 'stop' }, current)
    loginAvailable = false
    await s.jobs.control(
      s.owner,
      { ...control, revision: paused.revision, program: 'run' },
      current
    )
    await vi.waitFor(async () => expect((await s.read()).last?.exitCode).toBe(0), { timeout: 5000 })
    await s.restart()
    expect(await s.count()).toBe('x')
    expect(await s.read()).toMatchObject({
      paused: true,
      background: true,
      status: 'stopped',
      next: undefined
    })
    expect(await s.storage().programWorkspaces(current, true)).toEqual([])
  } finally {
    await s.close()
  }
})

it('clears the provisional process marker after a command fails to spawn', async () => {
  const s = await setup()
  try {
    const [missing] = await s.jobs.request(s.owner, {
      program: 'edit',
      selector,
      id: s.control.id,
      expectedRevision: s.control.revision,
      changes: { command: 'loupist-missing-program-for-spawn-test' }
    })
    await expect(
      s.jobs.control(
        s.owner,
        { ...s.control, revision: missing.revision, program: 'start' },
        current
      )
    ).rejects.toThrow()
    expect(await s.read()).toMatchObject({ pendingLaunch: false, status: 'stopped' })
  } finally {
    await s.close()
  }
})

// Three isolated profiles launch real child processes and wait for filesystem notifications.
it('requires fresh approval before restarting or resuming changed code on disk', async () => {
  let allow = true
  const prompts: { status: string; background?: boolean }[] = []
  let onApprove: (() => Promise<void>) | undefined
  const s = await setup(async (program) => {
    prompts.push({ status: program.status, background: program.background })
    if (onApprove) {
      const hook = onApprove
      onApprove = undefined
      await hook()
    }
    return allow
  })
  const paused = await setup(async (program) => {
    prompts.push({ status: program.status, background: program.background })
    return allow
  })
  const manual = await setup(async (program) => {
    prompts.push({ status: program.status, background: program.background })
    return allow
  })
  try {
    // 1. Unchanged approved daemon restarts without a fresh prompt and keeps auto-start.
    await s.jobs.control(s.owner, { ...s.control, program: 'start-and-enable' }, current)
    await vi.waitFor(async () => expect(await s.count()).toBe('x'), { timeout: 5000 })
    const initial = await s.read()
    prompts.length = 0
    await s.jobs.control(
      s.owner,
      { ...s.control, revision: initial.revision, program: 'restart' },
      current
    )
    expect(prompts).toHaveLength(0)
    await vi.waitFor(async () => expect(await s.count()).toBe('xx'), { timeout: 5000 })
    expect((await s.read()).autoStart).toBe(true)

    const beforeWatch = await s.read()
    expect(beforeWatch.status).toBe('running')
    await writeFile(s.file, source.replace("'x'", "'y'"))
    prompts.length = 0
    allow = false
    await expect(
      s.jobs.control(
        s.owner,
        { ...s.control, revision: beforeWatch.revision, program: 'restart' },
        current
      )
    ).rejects.toThrow('approval_required')
    expect(prompts).toEqual([{ status: 'modified', background: false }])
    expect(await s.count()).toBe('xx')

    // 3. Paused approved daemon edited on disk requires approval on resume.
    allow = true
    await paused.jobs.control(
      paused.owner,
      { ...paused.control, program: 'start-and-enable' },
      current
    )
    await vi.waitFor(async () => expect(await paused.count()).toBe('x'), { timeout: 5000 })
    await paused.jobs.control(paused.owner, { ...paused.control, program: 'stop' }, current)
    const stopped = await paused.read()
    expect(stopped.status).toBe('stopped')
    await writeFile(paused.file, source.replace("'x'", "'y'"))
    prompts.length = 0
    allow = false
    await expect(
      paused.jobs.control(
        paused.owner,
        { ...paused.control, revision: stopped.revision, program: 'start' },
        current
      )
    ).rejects.toThrow('approval_required')
    expect(prompts).toEqual([{ status: 'modified', background: false }])
    expect(await paused.count()).toBe('x')

    await expect(
      manual.jobs.control(manual.owner, { ...manual.control, program: 'start' }, current)
    ).rejects.toThrow('approval_required')
    await expect(manual.count()).rejects.toMatchObject({ code: 'ENOENT' })
    allow = true
    await manual.jobs.control(manual.owner, { ...manual.control, program: 'start' }, current)
    await vi.waitFor(async () => expect(await manual.count()).toBe('x'), { timeout: 5000 })
    const unapproved = await manual.read()
    expect(unapproved.autoStart).toBe(false)
    await writeFile(manual.file, source.replace("'x'", "'y'"))
    prompts.length = 0
    allow = false
    await expect(
      manual.jobs.control(
        manual.owner,
        { ...manual.control, revision: unapproved.revision, program: 'restart' },
        current
      )
    ).rejects.toThrow('approval_required')
    expect(prompts).toEqual([{ status: 'modified', background: false }])
    expect(await manual.count()).toBe('x')

    // 5. Real file watcher marks the edited approved daemon modified; deny rejects launch.
    await vi.waitFor(async () => expect((await s.read()).status).toBe('modified'), {
      timeout: 10000
    })
    const modified = await s.read()
    prompts.length = 0
    allow = false
    await expect(
      s.jobs.control(
        s.owner,
        { ...s.control, revision: modified.revision, program: 'restart' },
        current
      )
    ).rejects.toThrow('approval_required')
    expect(prompts).toEqual([{ status: 'modified', background: false }])
    expect(await s.count()).toBe('xx')
    expect((await s.read()).status).toBe('modified')

    // 6. Changing the file again during approval fails as stale without launching.
    prompts.length = 0
    allow = true
    onApprove = async () => {
      await writeFile(s.file, source.replace("'x'", "'z'"))
    }
    await expect(
      s.jobs.control(
        s.owner,
        { ...s.control, revision: modified.revision, program: 'restart' },
        current
      )
    ).rejects.toThrow('stale')
    expect(prompts).toEqual([{ status: 'modified', background: false }])
    expect(await s.count()).toBe('xx')

    // 7. Accepting the changed file runs it once while leaving auto-start disabled.
    prompts.length = 0
    allow = true
    await s.jobs.control(
      s.owner,
      { ...s.control, revision: modified.revision, program: 'restart' },
      current
    )
    expect(prompts).toEqual([{ status: 'modified', background: false }])
    await vi.waitFor(async () => expect(await s.count()).toBe('xxz'), { timeout: 5000 })
    const afterAccept = await s.read()
    expect(afterAccept.status).toBe('running')
    expect(afterAccept.autoStart).toBe(false)
  } finally {
    await Promise.allSettled([s.close(), paused.close(), manual.close()])
  }
}, 30000)

// A real daemon must start, exit and persist its process state across the shared worker.
it('retains the running program grant and exit record when a sibling session writes the same library', async () => {
  const s = await setup()
  const data = { programs: s.owner.scope }
  const primary = { ...s.owner, data }
  const sibling = {
    ...primary,
    workspace: 'folder:other',
    scope: 'b'.repeat(64),
    sibling: async () => true
  }
  try {
    await s.jobs.control(primary, { ...s.control, program: 'enable-background' }, current)
    const list = { program: 'list' as const, selector }
    expect(await s.jobs.request(sibling, list)).toMatchObject([{ autoStart: false }])
    const edit = {
      program: 'edit' as const,
      selector: 'id:@source',
      id: s.control.id,
      expectedRevision: s.control.revision,
      changes: { name: 'changed by a linked session' }
    }
    expect(linkedProgramAllowed(edit, true)).toBe(true)
    await expect(s.jobs.request({ ...sibling, sibling: undefined }, edit)).rejects.toThrow('stale')
    await expect(s.jobs.request(sibling, edit)).rejects.toThrow('stale')
    await expect(
      s.jobs.request(sibling, {
        program: 'remove',
        selector,
        id: s.control.id,
        expectedRevision: s.control.revision
      })
    ).rejects.toThrow('stale')
    await s.jobs.request(sibling, {
      program: 'register',
      selector,
      definition: { ...definition, name: 'other' }
    })
    expect(await s.storage().programWorkspaces(current, true)).toEqual([selector])
    expect(await s.jobs.request(primary, list)).toMatchObject([
      { autoStart: true, background: true },
      { name: 'other', autoStart: false }
    ])
    await s.jobs.control(primary, { ...s.control, program: 'stop' }, current)
    const record = await s.storage().read({ family: 'programs', scope: data.programs }, current)
    const saved = JSON.parse(record.body!.toString())
    expect(
      saved.items.find((item: { id: string }) => item.id === s.control.id).processId
    ).toBeUndefined()
    expect(saved.bindings[s.control.id].grant).toBe(primary.scope)
  } finally {
    await s.close()
  }
}, 30000)
