import { formatInputIssue } from '../../shared/loupist/input-issue'
import { ChartParams } from '../../shared/rpc-contract/chart-params'
import { parseOrcaSessionAddress } from '../../shared/agent-session/identity/orca-session-address'
import {
  getOptionalStringFlagAllowingEmpty,
  getPresentNonBlankStringFlag,
  getRequiredStringFlag
} from '../arguments/flags'
import { workspaceSelector } from './selector'
import { once } from 'node:events'
import { scriptInput, checkScriptResult } from './chart-script'
import { streamTargets, verifyChartSequence } from './stream-targets'
import { readStdin } from './input'
import { RuntimeClientError } from '../runtime/connection/types'
import { chartFlags, studyCommands } from '../specs/loupist-investment'
import type { CommandHandler } from '../dispatch/dispatch'

function invalid(message: string): never {
  throw new RuntimeClientError('invalid_argument', message)
}
function decode(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return invalid('Invalid chart JSON')
  }
}
function handler(action: string): CommandHandler {
  return async (context) => {
    const { client, cwd, flags, json } = context
    const flag = (name: string) => getPresentNonBlankStringFlag(flags, name)
    const workspace = flag('workspace')
    const selector = await workspaceSelector(workspace, cwd, client)
    if (action === 'stream' && flags.has('targets')) {
      if (['object', 'tf', 'seq', 'stream-id', 'recovery'].some((name) => flags.has(name))) {
        invalid('Configure each chart in --targets instead of using single-chart flags.')
      }
      return streamTargets(context, selector, decode(getRequiredStringFlag(flags, 'targets')))
    }
    const objectId =
      flag('object') ??
      ([
        'list',
        'study catalog',
        'template list',
        'script put',
        'script list',
        'script history',
        'script restore',
        'script get',
        'script delete',
        'script check',
        'script test'
      ].includes(action)
        ? 'list'
        : undefined)
    if (!objectId) {
      invalid('Specify --object <id> from chart list or the exact chartId from watchlist list.')
    }
    const send = async (command: unknown) => {
      const parsed = ChartParams.safeParse({ selector, objectId, command })
      if (!parsed.success) {
        const { message, details } = formatInputIssue(parsed.error)
        throw new RuntimeClientError('invalid_argument', message, details)
      }
      const result = await client.call('investment.chart', parsed.data)
      if (action.startsWith('script ')) {
        checkScriptResult(result.result)
      }
      if (parsed.data.command.action === 'stream') {
        verifyChartSequence(result.result, parsed.data.command.seq)
      }
      if (
        !process.stdout.write(
          `${JSON.stringify(result, null, json || action === 'stream' ? undefined : 2)}\n`
        )
      ) {
        await once(process.stdout, 'drain')
      }
    }
    const revision = flag('revision') === 'latest' ? undefined : flag('revision')
    const numberFlag = (name: string) => (flag(name) === undefined ? undefined : Number(flag(name)))
    const field = (name: string) => {
      const value = flag(name)
      if (value === undefined) {
        return
      }
      if (Buffer.byteLength(value) > 16384) {
        invalid('Chart setting is too large')
      }
      return decode(value)
    }
    if (action.includes(' ')) {
      if (action.startsWith('script ')) {
        return send(await scriptInput(action, cwd, flag, field))
      }
      const edit = {
        action: action.replace(' ', '-'),
        layoutRevision: numberFlag('expected-layout')
      }
      switch (action) {
        case 'study catalog':
        case 'template list':
          return send({ action: edit.action })
        case 'study list':
          return send({ action: edit.action, revision })
        case 'study values':
          return send({
            action: edit.action,
            id: flag('id'),
            revision,
            from: numberFlag('from'),
            to: numberFlag('to'),
            tail: numberFlag('tail')
          })
        case 'study add':
        case 'study update': {
          const target =
            action === 'study add'
              ? { type: flag('type')?.toUpperCase() }
              : { id: flag('id'), averageType: flag('type')?.toUpperCase() }
          const patch = {
            params: field('params'),
            styles: field('styles'),
            label: getOptionalStringFlagAllowingEmpty(flags, 'label'),
            visible: field('visible'),
            timeframes: field('timeframes')
          }
          if (
            action === 'study update' &&
            !flag('type') &&
            !flags.has('signal') &&
            Object.values(patch).every((value) => value === undefined)
          ) {
            invalid('Specify a setting to update.')
          }
          return send({
            ...edit,
            ...target,
            patch,
            ...(action === 'study update' && { signal: field('signal') })
          })
        }
        case 'study move':
          return send({ ...edit, id: flag('id'), direction: flag('direction') })
        case 'study remove':
          return send({ ...edit, id: flag('id') })
        case 'template save':
          return send({ ...edit, name: flag('name') })
        case 'template apply':
        case 'template delete':
          return send({
            ...edit,
            name: flag('name'),
            templateVersion: numberFlag('expected-templates')
          })
      }
    }
    switch (action) {
      case 'draw-update':
        return send({
          action,
          id: flag('id'),
          patch: field('patch'),
          layoutRevision: numberFlag('expected-layout')
        })
      case 'draw-delete':
        return send({ action, id: flag('id'), layoutRevision: numberFlag('expected-layout') })
      case 'layout':
        return send({
          action,
          layout: field('layout'),
          layoutRevision: numberFlag('expected-layout')
        })
      case 'select':
        return send({
          action,
          from: numberFlag('from'),
          to: numberFlag('to'),
          tf: flag('tf'),
          revision: numberFlag('revision'),
          layoutRevision: numberFlag('expected-layout')
        })
      case 'clear':
        return send({ action, scope: flag('scope'), layoutRevision: numberFlag('expected-layout') })
      case 'undo':
      case 'redo':
        return send({ action, layoutRevision: numberFlag('expected-layout') })
      case 'open': {
        const session = flag('session')
        await send({
          action,
          revision,
          sessionId: session ? (parseOrcaSessionAddress(session) ?? session) : undefined
        })
        break
      }
      case 'read-selection':
        await send({ action, revision })
        break
      case 'delete':
        await send({
          action,
          expectedCursor: Number(getRequiredStringFlag(flags, 'expected-cursor'))
        })
        break
      case 'rename':
        await send({ action, name: flag('name') })
        break
      case 'mode':
        await send({ action, mode: flag('mode')?.toLowerCase() })
        break
      case 'timeframe':
        await send({ action, tf: flag('tf') })
        break
      case 'indicator':
        if (Boolean(flag('add')) === Boolean(flag('remove'))) {
          invalid('Specify --add or --remove')
        }
        await send({ action, study: flag('add') ?? flag('remove'), enabled: !!flag('add') })
        break
      case 'zone':
      case 'mark':
      case 'draw': {
        const eventDate = flag('event-date')
        const kind = action === 'zone' ? 'zone' : flag('kind')
        await send({
          action: 'draw',
          kind,
          points: decode(getRequiredStringFlag(flags, 'points')),
          text: flag('text'),
          event: eventDate
            ? { eventDate, publishedAt: flag('published-at') ?? null, text: flag('text') ?? kind }
            : undefined
        })
        break
      }
      case 'load': {
        const source = flag('source')
        if (!source) {
          invalid(
            'Specify --source to identify the origin of these bars. Mark test data with --synthetic.'
          )
        }
        for await (const text of readStdin('json', 32 * 1024 * 1024)) {
          const value = decode(text)
          const data = value && typeof value === 'object' && 'bars' in value ? value : undefined
          await send({
            action,
            tf: flag('tf') ?? '1D',
            symbol: flag('symbol'),
            mode: flag('mode')?.toLowerCase(),
            bars: data?.bars ?? value,
            expectedCursor: numberFlag('expected-cursor'),
            replace: flags.has('replace') || undefined,
            source,
            ...(flags.has('synthetic') ? { synthetic: true } : {}),
            events: data && 'events' in data ? data.events : undefined
          })
          return
        }
        return invalid('Expected JSON bars')
      }
      case 'stream': {
        const streamId = getRequiredStringFlag(flags, 'stream-id')
        let seq = Number(flag('seq') ?? 1)
        let received = false
        for await (const text of readStdin('jsonl', 65536)) {
          const line = decode(text)
          const frames = Array.isArray(line) ? line : [line]
          await send({
            action,
            seq,
            streamId,
            frames,
            tf: flag('tf'),
            recovery: flags.has('recovery') || undefined
          })
          received = true
          seq++
        }
        if (!received) {
          invalid('Pipe at least one chart frame to stdin.')
        }
        break
      }
      default:
        await send({ action })
    }
  }
}
export const chartHandlers = Object.fromEntries(
  [...Object.keys(chartFlags), ...studyCommands.map(([path]) => path)].map((name) => [
    `chart ${name}`,
    handler(name)
  ])
)
