import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, lstat, open, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { formatInputIssue } from '../../shared/loupist/input-issue'
import { validateLensInput } from '../../shared/loupist/lens-request'
import { rawInput } from '../../shared/loupist/input'
import { LensParams } from '../../shared/rpc-contract/loupist-params'
import { getOptionalStringFlag, getPresentStringFlag } from '../arguments/flags'
import type { CommandSpec } from '../discovery/command-spec'
import type { HandlerContext } from '../dispatch/dispatch'
import { RuntimeClientError } from '../runtime/connection/types'
import { readStdin } from './input'

const normalizeDateFlag = (raw: string | undefined) =>
  raw && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim()) ? `${raw.trim()}T23:59:59.999999Z` : raw

function invalid(reason: string): never {
  throw new RuntimeClientError('invalid_argument', reason)
}

async function bundleText(file: string) {
  try {
    if (!(await lstat(file)).isFile()) {
      invalid('Choose a regular file.')
    }
    const bytes = await rawInput(createReadStream(file), 64 * 1024 * 1024)
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    invalid('Choose a readable UTF-8 Loupist bundle of at most 64 MiB.')
  }
}

async function exportBundle(file: string, result: unknown) {
  if (
    !result ||
    typeof result !== 'object' ||
    !('bundle' in result) ||
    typeof result.bundle !== 'string'
  ) {
    invalid('Loupist did not return a bundle.')
  }
  const temporary = join(dirname(file), `.loupist-${randomUUID()}.tmp`)
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      try {
        await handle.writeFile(result.bundle)
        await handle.sync()
      } finally {
        await handle.close()
      }
      // Publish complete bytes without replacing an existing file or symlink.
      await link(temporary, file)
    } finally {
      await unlink(temporary)
    }
  } catch {
    invalid('Choose an unused --out path in a writable directory that supports hard links.')
  }
  return { file, bytes: Buffer.byteLength(result.bundle) }
}

async function readObject() {
  for await (const data of readStdin('json', 1024 * 1024)) {
    try {
      const input: unknown = JSON.parse(data)
      if (input && typeof input === 'object' && !Array.isArray(input)) {
        return input
      }
    } catch {
      break
    }
  }
  invalid('Pipe one JSON object to --stdin.')
}

export async function runWikiCommand(
  { cwd, client, flags, json }: HandlerContext,
  spec: CommandSpec,
  selector: string
) {
  const flag = (key: string) => getOptionalStringFlag(flags, key)
  const action = (spec.path[0] === 'lens' ? spec.path.slice(1) : spec.path).join('.')
  const file = flag('file')
  const out = flag('out')
  if (
    (spec.positionalArgs ?? []).some((key) => !flag(key)) ||
    (spec.allowedFlags.includes('stdin') &&
      !flags.has('stdin') &&
      !(action === 'compare' && flag('page'))) ||
    (spec.allowedFlags.includes('out') && !out) ||
    (spec.allowedFlags.includes('expected-revision') && !flag('expected-revision'))
  ) {
    invalid(spec.usage)
  }
  const stdin = flags.has('stdin') ? await readObject() : undefined
  const parsed = LensParams.safeParse({
    selector,
    lens: {
      action,
      id: flag('id') ?? flag('page'),
      query: flag('query') ?? getPresentStringFlag(flags, 'target'),
      tag: flag('tag'),
      kind: flag('kind'),
      includeHistory: flags.has('history') || undefined,
      historyBodies: (action === 'page.show' && flags.has('history')) || undefined,
      offset: flags.has('offset') ? Number(flag('offset')) : undefined,
      limit: flags.has('limit') ? Number(flag('limit')) : undefined,
      mode: flag('mode'),
      expectedRevision: flags.has('expected-revision')
        ? Number(flag('expected-revision'))
        : undefined,
      input: flags.has('preview')
        ? { previewOnly: true }
        : action === 'forecast.history'
          ? {
              asOf: normalizeDateFlag(getPresentStringFlag(flags, 'as-of')),
              brief: flags.has('brief')
            }
          : action === 'compare' && flags.has('discover')
            ? { ...stdin, discover: true }
            : stdin,
      bundle: file ? await bundleText(resolve(cwd, file)) : undefined
    }
  })
  try {
    if (!parsed.success) {
      throw parsed.error
    }
    validateLensInput(parsed.data.lens)
  } catch (error) {
    const { message, details } = formatInputIssue(error)
    throw new RuntimeClientError('invalid_argument', message, details)
  }
  const response = await client.call('investment.lens', parsed.data)
  const result = out ? await exportBundle(resolve(cwd, out), response.result) : response.result
  process.stdout.write(`${JSON.stringify({ ...response, result }, null, json ? undefined : 2)}\n`)
}
