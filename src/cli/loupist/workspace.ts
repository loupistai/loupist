import { formatInputIssue } from '../../shared/loupist/input-issue'
import { validateWorldProposal } from '../../shared/loupist/world-relationship'
import { ProgramParams } from '../../shared/rpc-contract/program-params'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { PortfolioPages } from './portfolio-pages'
import { submitPortfolio } from './portfolio'
import { recallResearch } from './research-recall'
import { recordResearch } from './research-record'
import { readStdin } from './input'

const normalizeDateFlag = (raw: string | undefined) =>
  raw && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim()) ? `${raw.trim()}T23:59:59.999999Z` : raw
import {
  maxPortfolioFrameBytes,
  PortfolioParams,
  KnowledgeParams
} from '../../shared/rpc-contract/loupist-params'
import { getOptionalStringFlag, getPresentStringFlag } from '../arguments/flags'
import {
  hasAnyChatCallerSignal,
  hasCompleteSameHostChatCallerEnv
} from '../orchestration/identity/orchestration-compatibility-envelope'
import { workspaceSelector } from './selector'
import { workspaceCommands } from '../specs/loupist'
import { wikiCommands } from '../specs/lens'
import { runWikiCommand } from './lens'
import type { CommandHandler } from '../dispatch/dispatch'
import { RuntimeClientError } from '../runtime/connection/types'

function invalid(error?: unknown): never {
  if (error) {
    const { message, details } = formatInputIssue(error)
    throw new RuntimeClientError('invalid_argument', message, details)
  }
  throw new RuntimeClientError(
    'invalid_argument',
    'Check the workspace, command flags and UTF-8 input.'
  )
}
const wikiSpecs = new Map(wikiCommands.map((spec) => [spec.path.join(' '), spec]))

function handler(path: string[]): CommandHandler {
  const wiki = wikiSpecs.get(path.join(' '))
  return async (context) => {
    const { client, flags, cwd, json } = context
    const [group, action, commandName, subcommand] =
      path[0] === 'world' || path[0] === 'lens' ? ['knowledge', ...path] : path
    const verb =
      action === 'signal'
        ? `signal.${commandName}`
        : action === 'world' && subcommand
          ? `${commandName}.${subcommand}`
          : commandName
    if (
      hasAnyChatCallerSignal(process.env) &&
      (client.isRemote || !hasCompleteSameHostChatCallerEnv(process.env))
    ) {
      throw new RuntimeClientError(
        'session_caller_missing',
        'This chat session could not be identified on this host, so workspace CLI access was refused.'
      )
    }
    if (
      group === 'knowledge' &&
      (flags.has('authority') ||
        (action === 'ingest' && (!flags.has('stdin') || flags.has('source'))))
    ) {
      invalid()
    }
    const flag = (key: string) => getOptionalStringFlag(flags, key)
    const base = getPresentStringFlag(flags, 'request-id')
    const library = getPresentStringFlag(flags, 'library')
    const workspace = getPresentStringFlag(flags, 'workspace')
    const selector = await workspaceSelector(workspace, cwd, client)
    if (wiki) {
      return runWikiCommand(context, wiki, selector)
    }
    if (group === 'knowledge' && (action === 'recall' || action === 'record')) {
      const print = (result: unknown) =>
        process.stdout.write(
          `${JSON.stringify({ ok: true, result }, null, json ? undefined : 2)}\n`
        )
      if (action === 'recall') {
        print(
          await recallResearch(client, selector, flag('query') ?? '', library, flags.has('brief'))
        )
        return
      }
      if (!flags.has('stdin')) {
        invalid()
      }
      const requestId = base ?? randomUUID()
      for await (const input of readStdin('json', 1048576)) {
        const result = await recordResearch(client, selector, requestId, input)
        if (result.status !== 'complete') {
          throw new RuntimeClientError(
            'knowledge_record_incomplete',
            'Loupist did not complete every save. Check the receipts before retrying with the same request ID.',
            result
          )
        }
        print(result)
        return
      }
      invalid()
    }
    if (action === 'program') {
      const arrays: Record<string, unknown> = {}
      for (const field of ['args', 'targets', 'connection', 'read-only-data']) {
        if (flags.has(field)) {
          try {
            arrays[field === 'read-only-data' ? 'readOnlyData' : field] = JSON.parse(
              flag(field) ?? ''
            )
          } catch (error) {
            invalid(error)
          }
        }
      }
      const changes = Object.fromEntries(
        ['command', 'name', 'cwd', 'kind', 'mode', 'schedule']
          .filter((key) => flags.has(key))
          .map((key) => [key, flag(key)])
      )
      const parsed = ProgramParams.safeParse({
        selector,
        program: verb,
        ...(flags.has('expected-revision') ? { expectedRevision: flag('expected-revision') } : {}),
        ...(flags.has('id') ? { id: flag('id') } : {}),
        ...(verb === 'register'
          ? {
              definition: {
                cwd: '.',
                kind: 'daemon',
                args: [],
                ...arrays,
                ...changes
              }
            }
          : verb === 'edit'
            ? { changes: { ...changes, ...arrays } }
            : {})
      })
      if (!parsed.success) {
        invalid(parsed.error)
      }
      const response = await client.call('investment.programs', parsed.data)
      process.stdout.write(`${JSON.stringify(response, null, json ? undefined : 2)}\n`)
      return
    }
    const streaming = action === 'stream'
    const stdin =
      streaming ||
      ['propose', 'ingest'].includes(action) ||
      verb === 'signal.add' ||
      verb === 'propose' ||
      ['identity.merge', 'identity.split', 'identity.undo', 'claim.supersede', 'extract'].includes(
        verb
      )
    const num = (key: string) => (flag(key) === undefined ? undefined : Number(flag(key)))
    let count = 0
    const submit = async (input?: string) => {
      const requestId = base ? (streaming ? `${base}-${count}` : base) : randomUUID()
      const params = { selector, requestId, action: action === 'signal' ? 'world' : action }
      count++
      let result
      if (group === 'portfolio') {
        let frame: unknown
        if (input) {
          try {
            frame = JSON.parse(input)
          } catch (error) {
            invalid(error)
          }
        }
        const parsed = PortfolioParams.safeParse({
          ...params,
          ...(['ingest', 'stream', 'propose'].includes(action) ? { frame } : {}),
          ...(flags.has('marks-only') ? { marksOnly: true } : {}),
          ...(['list', 'summary', 'history', 'create', 'rename', 'delete', 'undo'].includes(action)
            ? { book: flag('book') }
            : {}),
          ...(action === 'list' ? { pending: flags.has('pending') } : {}),
          ...(action === 'history'
            ? { limit: num('limit'), beforeRevision: num('before-revision') }
            : {}),
          ...(action === 'create' ? { mode: flag('mode') } : {}),
          ...(action === 'create' || action === 'rename' ? { name: flag('name') } : {}),
          ...(action === 'apply' || action === 'discard'
            ? { proposalId: flag('proposal-id') }
            : {}),
          ...(['rename', 'delete', 'undo', 'apply'].includes(action)
            ? { expectedRevision: num('expected-revision') }
            : {})
        })
        if (!parsed.success) {
          invalid(parsed.error)
        }
        result = await submitPortfolio(context, parsed.data)
      } else {
        const args = Object.fromEntries(
          ['ref', 'agent', 'model', 'effort', 'query', 'title', 'publisher', 'url', 'date'].flatMap(
            (key) => (flag(key) ? [[key, flag(key)]] : [])
          )
        )
        const parsed = KnowledgeParams.safeParse({
          ...params,
          ...args,
          ...(action === 'ingest'
            ? { input, ...(flags.has('enrich') ? { enrich: true } : {}) }
            : {}),
          ...(action === 'world' && ['graph', 'paths', 'compare', 'search'].includes(verb)
            ? {
                mode: flag('mode'),
                from: flag('from'),
                to: flag('to'),
                communityId: flag('community'),
                audience: flag('audience'),
                asOf: normalizeDateFlag(flag('as-of')),
                validAt: normalizeDateFlag(flag('valid-at')),
                limit: num('limit'),
                cursor: num('cursor'),
                generation: num('generation'),
                hops: num('hops')
              }
            : {}),
          ...(verb ? { verb, input, expectedRevision: num('expected-revision') } : {})
        })
        if (!parsed.success) {
          invalid(parsed.error)
        }
        if (action === 'world' && verb === 'propose') {
          try {
            validateWorldProposal(JSON.parse(input ?? ''))
          } catch (error) {
            invalid(error)
          }
        }
        result = await client.call('investment.knowledge', parsed.data)
      }
      if (
        !process.stdout.write(
          `${JSON.stringify(result, null, json || streaming ? undefined : 2)}\n`
        )
      ) {
        await once(process.stdout, 'drain')
      }
      return result.result
    }
    if (!stdin) {
      await submit()
      return
    }
    const mode = streaming ? 'jsonl' : group === 'knowledge' ? 'source' : 'json'
    const pages = group === 'portfolio' && streaming ? new PortfolioPages() : undefined
    for await (const line of readStdin(
      mode,
      group === 'portfolio' ? maxPortfolioFrameBytes : 1048576
    )) {
      let payload = line
      if (pages) {
        let value: unknown
        try {
          value = JSON.parse(line)
        } catch {
          invalid()
        }
        const packet = pages.collect(value)
        if (!('frame' in packet)) {
          if (
            !process.stdout.write(
              `${JSON.stringify({ ok: true, result: { status: 'buffered', ...packet } })}\n`
            )
          ) {
            await once(process.stdout, 'drain')
          }
          continue
        }
        payload = JSON.stringify(packet.frame)
      }
      const response = await submit(payload)
      if (
        streaming &&
        (!response ||
          typeof response !== 'object' ||
          !('status' in response) ||
          response.status !== 'committed')
      ) {
        break
      }
    }
    pages?.finish()
    if (!count) {
      invalid()
    }
  }
}
export const workspaceHandlers = Object.fromEntries(
  workspaceCommands.map(({ path }) => [path.join(' '), handler(path)])
)
