import type { DatabaseSync } from 'node:sqlite'

import { compareDecimals, testDecimal } from '../../../shared/loupist/decimal-check'
import {
  decimalLiteral,
  snapshot,
  type BoundObservation,
  type EntityRef,
  type LensCheck,
  type PortableDimension,
  type WorldBindingPort
} from '../../../shared/loupist/lens-wiki'

type Operand = { entity: EntityRef; dimension: PortableDimension }
type Snapshot = NonNullable<LensCheck['lastSnapshot']>
type Reading = {
  period: string
  values: string[]
  observedAt: string
  contested: boolean
  private: boolean
  imported: boolean
  witnesses?: Pick<BoundObservation, 'sourceTitle' | 'excerpt' | 'value' | 'observedAt'>[]
}
type Result = {
  state: Snapshot['state']
  source: 'live' | 'offline' | 'none'
  imported?: boolean
  snapshot?: Snapshot
  alert: boolean
  save?: boolean
}

function sameUnit(a: PortableDimension, b: PortableDimension) {
  return (
    a.unit === b.unit &&
    a.currency === b.currency &&
    a.basis === b.basis &&
    (a.shareClass ?? null) === (b.shareClass ?? null) &&
    a.measurementScope === b.measurementScope
  )
}
export function matches(a: PortableDimension, b: PortableDimension) {
  return a.metric === b.metric && sameUnit(a, b)
}

// ISO calendar periods are ordered by their exclusive upper bound.
export function end(period: string) {
  const m = /^(\d{4})(?:-(?:Q([1-4])|(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?))?$/.exec(period)
  if (!m) {
    return Number.NaN
  }
  if (m[4]) {
    const date = Date.parse(period)
    return Number.isFinite(date) && new Date(date).toISOString().startsWith(period)
      ? date + 86400000
      : Number.NaN
  }
  return Date.UTC(Number(m[1]), m[2] ? Number(m[2]) * 3 : m[3] ? Number(m[3]) : 12, 1)
}
export function read(
  world: WorldBindingPort,
  target: Operand,
  now: number,
  includeWitnesses = false
): Reading | 'ambiguous' | undefined {
  const entity = world.resolveEntity(target.entity)
  if (entity.status !== 'bound') {
    return entity.status === 'ambiguous' ? 'ambiguous' : undefined
  }
  const { dimension } = target
  const wanted = dimension.periodSelector
  let selected: BoundObservation[] = []
  let latest = -Infinity
  for (const row of world.getObservations(entity.localWorldId, dimension)) {
    if (!matches(row.dimension, dimension) || Date.parse(row.observedAt) > now) {
      continue
    }
    const cut = end(row.period)
    if (
      !Number.isFinite(cut) ||
      (wanted.mode === 'exact' ? row.period !== wanted.period : cut > now)
    ) {
      continue
    }
    if (
      row.dimension.periodSelector.mode === 'exact' &&
      row.dimension.periodSelector.period !== row.period
    ) {
      continue
    }
    if (cut > latest) {
      selected = []
      latest = cut
    }
    if (cut === latest) {
      selected.push(row)
    }
  }
  if (!selected.length) {
    return
  }
  if (
    selected.some(
      (o) =>
        o.period !== selected[0].period ||
        !decimalLiteral.safeParse(o.value).success ||
        !Number.isFinite(Date.parse(o.observedAt))
    )
  ) {
    return 'ambiguous'
  }
  const values = [...new Set(selected.map((o) => o.value))]
  if (values.length > 256) {
    return 'ambiguous'
  }
  values.sort((a, b) => {
    const diff = compareDecimals(a, b)
    return diff < 0n ? -1 : diff === 0n ? 0 : 1
  })
  const observedAt = selected.reduce((a, b) =>
    Date.parse(a.observedAt) > Date.parse(b.observedAt) ? a : b
  ).observedAt
  return {
    period: selected[0].period,
    values,
    observedAt,
    contested:
      selected.some((o) => o.contested) || compareDecimals(values[0], values.at(-1)!) !== 0n,
    private: selected.some((o) => o.restricted),
    imported: selected.some((o) => o.imported),
    ...(includeWitnesses && {
      witnesses: selected.map(({ sourceTitle, excerpt, value, observedAt }) => ({
        sourceTitle,
        excerpt,
        value,
        observedAt
      }))
    })
  }
}

const unbound: Result = { state: 'unbound', source: 'none', alert: false }
export function evaluateCheck(check: LensCheck, world: WorldBindingPort, now = Date.now()): Result {
  const { target, triggerWhen: predicate } = check
  const a = target.kind === 'metric' ? target : target.left
  const b = target.kind === 'derived' ? target.right : undefined
  if (b && !sameUnit(a.dimension, b.dimension)) {
    return unbound
  }
  const requireSamePeriod =
    a.dimension.periodSelector.mode === 'latest' && b?.dimension.periodSelector.mode === 'latest'
  const left = read(world, a, now)
  const right = b && read(world, b, now)
  if (left === 'ambiguous' || right === 'ambiguous') {
    return unbound
  }
  if (!left || (b && !right)) {
    const saved = check.lastSnapshot
    return saved &&
      Date.parse(saved.observedAt) <= now &&
      (!requireSamePeriod || saved.period === saved.rightPeriod)
      ? { state: saved.state, source: 'offline', snapshot: saved, alert: false }
      : unbound
  }
  if (requireSamePeriod && left.period !== right?.period) {
    return unbound
  }
  const observedAt =
    right && Date.parse(right.observedAt) < Date.parse(left.observedAt)
      ? right.observedAt
      : left.observedAt
  const contested = left.contested || right?.contested
  let state: Snapshot['state'] = 'ok'
  if (contested) {
    state = 'contested'
  } else if (predicate.op === 'stale') {
    if (now - Date.parse(observedAt) > predicate.maxAgeDays * 86400000) {
      state = 'stale'
    }
  } else if (predicate.op !== 'contested') {
    const matched = testDecimal(
      left.values[0],
      predicate,
      target.kind === 'derived' && right ? { op: target.op, right: right.values[0] } : undefined
    )
    if (matched === undefined) {
      return unbound
    }
    if (matched) {
      state = 'triggered'
    }
  }
  const reading = snapshot.parse({
    period: left.period,
    values: left.values,
    observedAt,
    state,
    ...(right && { rightPeriod: right.period, rightValues: right.values })
  })
  const imported = left.imported || right?.imported === true
  const alert =
    check.enabled &&
    !imported &&
    (state === 'contested'
      ? check.alertOnContested || predicate.op === 'contested'
      : state !== 'ok')
  return {
    state,
    source: 'live',
    snapshot: reading,
    ...(imported && { imported }),
    alert,
    save: !left.private && !right?.private && !imported
  }
}

export function evaluateChecks(
  db: DatabaseSync,
  checks: LensCheck[],
  world: WorldBindingPort,
  persist: boolean,
  onTriggered?: (check: LensCheck) => void
) {
  if (!persist) {
    return checks.map((check) => {
      const { save: _, ...result } = evaluateCheck(check, world)
      return { id: check.id, ...result, fresh: false }
    })
  }
  db.exec('CREATE TABLE IF NOT EXISTS lens_alerts(id TEXT PRIMARY KEY,state TEXT NOT NULL)')
  const get = db.prepare('SELECT state FROM lens_alerts WHERE id=?')
  const set = db.prepare('INSERT OR REPLACE INTO lens_alerts VALUES (?,?)')
  return checks.map((check) => {
    const { save, ...result } = evaluateCheck(check, world)
    const previous = get.get(check.id)?.state
    const fresh = persist && result.alert && previous !== result.state
    if (
      fresh &&
      previous === 'ok' &&
      check.lastSnapshot?.state === 'ok' &&
      (result.state === 'triggered' ||
        (result.state === 'stale' && check.triggerWhen.op === 'stale') ||
        (result.state === 'contested' && check.triggerWhen.op === 'contested')) &&
      save
    ) {
      onTriggered?.(check)
    }
    if (persist && result.source === 'live') {
      set.run(check.id, result.alert ? result.state : 'ok')
      if (save) {
        check.lastSnapshot = result.snapshot
      }
    }
    return { id: check.id, ...result, fresh }
  })
}

export function validateSnapshot(check: LensCheck) {
  const { target, triggerWhen: predicate, lastSnapshot: s } = check
  if (predicate.op === 'between' && compareDecimals(predicate.min, predicate.max) > 0n) {
    return false
  }
  if (!s) {
    return true
  }
  const validPeriod = (period: string, dimension: PortableDimension) =>
    Number.isFinite(end(period)) &&
    (dimension.periodSelector.mode === 'latest' || dimension.periodSelector.period === period)
  const a = target.kind === 'metric' ? target : target.left
  if (!validPeriod(s.period, a.dimension)) {
    return false
  }
  if (target.kind === 'derived') {
    if (
      !s.rightValues ||
      !s.rightPeriod ||
      !validPeriod(s.rightPeriod, target.right.dimension) ||
      !sameUnit(a.dimension, target.right.dimension)
    ) {
      return false
    }
  } else if (s.rightValues || s.rightPeriod) {
    return false
  }
  const conflict = (values: string[]) =>
    values.some((value) => compareDecimals(value, values[0]) !== 0n)
  if (s.state === 'contested') {
    return true
  }
  if (conflict(s.values) || (s.rightValues && conflict(s.rightValues))) {
    return false
  }
  if (predicate.op === 'stale') {
    return s.state === 'stale' || s.state === 'ok'
  }
  if (predicate.op === 'contested') {
    return s.state === 'ok'
  }
  const triggered = testDecimal(
    s.values[0],
    predicate,
    target.kind === 'derived' && s.rightValues
      ? { op: target.op, right: s.rightValues[0] }
      : undefined
  )
  return triggered !== undefined && s.state === (triggered ? 'triggered' : 'ok')
}
