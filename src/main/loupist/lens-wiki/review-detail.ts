import { z } from 'zod'
import { translateMain } from '../../i18n/main-i18n'
import { evolutionInput, type LensRequest } from '../../../shared/loupist/lens-request'
import {
  checkDefinition,
  lensCheck,
  type PortableDimension
} from '../../../shared/loupist/lens-wiki'
import { requireThat } from '../contract'

function state(on: boolean) {
  return on
    ? translateMain('investment.wiki.on', 'On')
    : translateMain('investment.wiki.off', 'Off')
}

function dimension(d: PortableDimension) {
  return [
    d.metric,
    d.unit,
    d.currency,
    d.basis,
    d.measurementScope,
    d.shareClass,
    d.periodSelector.mode === 'exact' ? d.periodSelector.period : d.periodSelector.mode
  ]
    .filter(Boolean)
    .join(' · ')
}
function condition(input: unknown) {
  const { target, label, triggerWhen: p, enabled, alertOnContested } = checkDefinition.parse(input)
  const metric =
    target.kind === 'metric'
      ? [target.entity.name, dimension(target.dimension)]
      : [
          target.left.entity.name,
          dimension(target.left.dimension),
          target.op,
          target.right.entity.name,
          dimension(target.right.dimension)
        ]
  const rule =
    p.op === 'between'
      ? [p.inclusive === false ? '(' : '[', p.min, ',', p.max, p.inclusive === false ? ')' : ']']
      : p.op === 'contested'
        ? [p.op]
        : p.op === 'stale'
          ? [p.op, p.maxAgeDays]
          : [p.op, p.decimal]
  return [
    label,
    state(enabled),
    ...metric,
    rule.join(' '),
    alertOnContested && translateMain('investment.lens.alertAlso', 'Also alerts on conflicts.')
  ]
    .filter(Boolean)
    .join(' · ')
}
function excerpts(before: string, after: string) {
  let i = 0
  while (i < before.length && before[i] === after[i]) {
    i++
  }
  const start = Math.max(0, i - 180)
  return [before, after]
    .map(
      (s) =>
        (start ? '…' : '') + s.slice(start, start + 1800) + (s.length > start + 1800 ? '…' : '')
    )
    .join('\n→\n')
}
export function lensReviewDetail(project: string, request: LensRequest, current: unknown) {
  const { input, action } = request
  const record = z.record(z.string(), z.unknown()).parse(current)
  const page = z
    .object({ title: z.string().optional(), revision: z.number().optional() })
    .parse(record.page ?? record)
  const rows = [
    project,
    page.title,
    page.revision !== undefined
      ? `${translateMain('investment.data.revision', 'Revision')} ${page.revision}`
      : undefined
  ]
  switch (action) {
    case 'rules.set':
    case 'rules.toggle':
      rows.push(translateMain('investment.wiki.rules', 'My Rules'))
      if (typeof input?.enabled === 'boolean') {
        rows.push(state(input.enabled))
      }
      if (typeof input?.markdown === 'string') {
        rows.push(input.markdown)
      }
      break
    case 'page.archive':
      rows.push(translateMain('components.settings.workspaceCleanup.rules.archive', 'Archive'))
      break
    case 'suggestion.resolve': {
      const draft = z.object({ title: z.string(), body: z.string() })
      const before = draft.parse(record.current)
      const after = draft.parse(record.draft)
      rows.push(
        input?.accept
          ? translateMain('investment.wiki.accept', 'Accept edit')
          : translateMain('investment.wiki.dismiss', 'Keep mine'),
        after.title,
        excerpts(before.body, after.body)
      )
      break
    }
    case 'check.upsert':
    case 'check.remove': {
      const {
        createdAt: _created,
        createdBy: _author,
        pageId: _page,
        lastSnapshot: _snapshot,
        ...prior
      } = lensCheck.parse(record.check)
      rows.push(
        translateMain('investment.lens.checks', 'Checks'),
        condition(prior),
        action === 'check.remove'
          ? translateMain('investment.lens.removeCheck', 'Remove check?')
          : `→\n${condition(input)}`
      )
      break
    }
    case 'evolution.add': {
      const { summary, prediction: p } = evolutionInput.parse(input)
      requireThat(p?.kind === 'review', 'denied')
      rows.push(
        translateMain('investment.lens.forecasts.history', 'Forecast history'),
        p.forecastId,
        p.observedAt,
        summary,
        ...p.outcomes.map(
          (o) =>
            `${o.target} · ${
              o.occurred
                ? translateMain('investment.lens.forecasts.occurred', 'Occurred')
                : translateMain('investment.lens.forecasts.absent', 'Did not occur')
            }`
        ),
        p.hypothesis ?? undefined,
        p.lesson
      )
      break
    }
    default:
      throw new Error('denied')
  }
  return rows
    .filter(Boolean)
    .join('\n')
    .replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => `⟨U+${c.codePointAt(0)?.toString(16)}⟩`)
}
