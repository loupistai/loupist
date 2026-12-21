import { randomUUID } from 'node:crypto'
import type { McpServerWorkspaces } from '../../../shared/mcp-servers/mcp-servers'
import {
  changeHostEntries,
  readHostEntries,
  entryById,
  storedView,
  nameTaken
} from '../../mcp-servers/mcp-host-list'
import { mcpHostListFolder } from '../../mcp-servers/mcp-host-list-folder'
import { readBotToolCredentialsReader } from '../../bots/bot-tool-credentials-async'
import { BotFailureError } from '../../../shared/bots/bot-failure-copy'
import type { BotToolServer } from '../../../shared/bot-tools'
import { INVESTMENT_APPS } from '../../../shared/loupist/investment-apps'
import type { ManagedBotToolInput } from '../../../shared/rpc-contract/bots-tools-params'
import { newBotToolCredentialId } from '../../bots/bot-tool-credentials'
import { managedTool } from '../../bots/bot-tool-extensions'
import { listedBotOwnTools, type BotToolNewCredential } from '../../bots/bot-tools-file'
import { addBotTool, botToolNameTaken, type BotToolsHome } from '../../bots/bot-tools-host'
import { connection, connections, type Connection } from './index'
import { RateLimit } from './limits'
import { verify } from './server'
import { VerificationError } from './types'
import { ToolCredentialSealingError } from '../../bots/bot-tool-credential-envelope'

function credentialFailure(error: unknown): never {
  if (error instanceof ToolCredentialSealingError) {
    throw new Error('INVESTMENT_KEYRING')
  }
  throw error
}

export function parseSetup(input: ManagedBotToolInput) {
  const app = INVESTMENT_APPS.find((a) => a.id === input.id)
  const { environment, orders } = input.options
  const fields = Object.fromEntries(
    Object.entries(input.fields).filter(([, value]) => value !== '')
  )
  const invalid = () => new Error('INVESTMENT_VERIFY')
  if (
    !app ||
    (environment !== 'live' && environment !== 'paper') ||
    typeof orders !== 'boolean' ||
    (orders && !app.orders) ||
    (environment === 'paper' && !app.paper && app.id !== 'alpaca')
  ) {
    throw invalid()
  }
  if (Object.keys(fields).some((k) => !app.fields.some((field) => field.key === k))) {
    throw invalid()
  }
  for (const field of app.fields) {
    const value = fields[field.key]
    if (!value && field.optional) {
      continue
    }
    if (!value || !/^[!-~]{1,4096}$/.test(value) || (field.pattern && !field.pattern.test(value))) {
      throw invalid()
    }
  }
  if (
    app.orders &&
    (orders || Object.keys(fields).length > 0) &&
    app.fields.some((field) => !fields[field.key])
  ) {
    throw invalid()
  }
  const c = connection(
    app,
    app.id === 'alpaca' ? 'paper' : environment,
    orders,
    Boolean(app.alternate && fields[app.alternate.field])
  )
  return { c, fields }
}

export function matchingReadAccount(
  source: Connection,
  previous: Record<string, string>,
  next: ReturnType<typeof parseSetup>
) {
  if (
    source.orders ||
    source.oauth ||
    source.app.kind === 'local' ||
    next.c.orders ||
    next.c.url !== source.url ||
    next.c.environment !== source.environment
  ) {
    return false
  }
  const account = source.app.fields.find((field) => field.key.endsWith('_ACCOUNT'))?.key
  if (account) {
    return (
      !!previous[account] &&
      previous[account] === next.fields[account] &&
      (source.app.id !== 'toss' || previous.TOSS_CLIENT_ID === next.fields.TOSS_CLIENT_ID)
    )
  }
  return !source.app.orders
}

export async function registerProfile(
  input: ManagedBotToolInput,
  workspaces?: McpServerWorkspaces,
  signal?: AbortSignal,
  rotation?: { expected: string; credential: string }
) {
  const { c, fields } = parseSetup(input)
  if (c.orders) {
    throw new Error('INVESTMENT_VERIFY')
  }
  if (!c.oauth) {
    try {
      await verify(c, fields, signal ?? new AbortController().signal)
    } catch (error) {
      if (error instanceof VerificationError) {
        throw error
      }
      if (error instanceof Error && error.message === 'Unauthorized') {
        throw new VerificationError('AUTH')
      }
      if (error instanceof RateLimit) {
        throw new Error('INVESTMENT_QUOTA')
      }
      throw new Error(
        error instanceof Error && error.message === 'EGW00133' ? 'EGW00133' : 'INVESTMENT_VERIFY'
      )
    }
  }
  const folder = mcpHostListFolder()
  const credential = rotation?.credential ?? `investment_profile_${newBotToolCredentialId()}`
  const name = c.app.id
  const server: BotToolServer = { name, url: c.url, credential, transport: 'http' }
  const entry: BotToolNewCredential = c.oauth
    ? { url: c.url, signIn: true }
    : { url: c.url, source: 'investment', headers: fields }
  let id: string = randomUUID()
  let resetWorkspaces = false
  let expected = rotation?.expected
  if (input.replace && !rotation && (c.app.orders || c.app.auth === 'broker')) {
    const old = (await readHostEntries(folder)).entries.find((e) => e.server.name === name)?.server
    expected = old && 'url' in old ? old.credential : undefined
    const saved = expected && (await readBotToolCredentialsReader(folder)).credential(expected)
    resetWorkspaces =
      !saved || saved.url !== c.url || !matchingReadAccount(c, saved.headers, { c, fields })
  }
  await changeHostEntries(
    folder,
    (entries) => {
      signal?.throwIfAborted()
      const previous = entries.find((e) => e.server.name === name)
      if (input.replace) {
        if (
          !previous ||
          managedTool(previous.server)?.id !== name ||
          (expected && (!('url' in previous.server) || previous.server.credential !== expected))
        ) {
          throw new BotFailureError('toolGone')
        }
        id = previous.id
        const extras = resetWorkspaces
          ? { ...previous.extras, workspaces: { later: false, on: [], off: [] } }
          : previous.extras
        return entries.map((e) => (e === previous ? { ...e, extras, server } : e))
      }
      if (previous) {
        throw nameTaken(name)
      }
      return [...entries, { id, server, extras: { id, ...(workspaces ? { workspaces } : {}) } }]
    },
    { credentials: new Map([[credential, entry]]) }
  ).catch(credentialFailure)
  return storedView(folder, id)
}

export async function addInvestmentApp(
  home: BotToolsHome,
  input: ManagedBotToolInput,
  desktop: boolean,
  signal?: AbortSignal,
  review?: { credential: string; link?: string; current: () => boolean }
) {
  const { environment, orders, profileId } = input.options
  const name = input.id
  if (typeof orders !== 'boolean' || (orders && environment === 'live' && !desktop)) {
    throw new Error('INVESTMENT_VERIFY')
  }
  if (typeof profileId !== 'string') {
    const { c, fields } = parseSetup(input)
    // A public feed needs no profile, secret or network handshake during bot creation.
    if (
      input.options.publicFeed === true &&
      c.app.publicFeed &&
      !c.oauth &&
      !orders &&
      !input.replace &&
      !Object.keys(fields).length
    ) {
      const credential = `investment_link_${newBotToolCredentialId()}`
      const server: BotToolServer = { name, url: c.url, credential, transport: 'http' }
      await addBotTool(
        home,
        server,
        new Map([[credential, { url: c.url, source: 'investment', headers: {} }]]),
        { signal }
      ).catch(credentialFailure)
      return (await listedBotOwnTools([server], home.folder))[0]!
    }
    const taken = await botToolNameTaken(home, name, input.replace ? name : undefined)
    if (taken) {
      throw taken
    }
  }
  const folder = mcpHostListFolder()
  const id =
    typeof profileId === 'string'
      ? profileId
      : (
          await registerProfile(
            { ...input, options: { environment, orders: false }, replace: false },
            { later: false, on: [], off: [] },
            signal
          )
        ).id
  const { server: profile } = await entryById(folder, id)
  if (!('url' in profile) || !profile.credential?.startsWith('investment_profile_')) {
    throw new Error('INVESTMENT_VERIFY')
  }
  const source = connections.get(profile.url)
  const reader = await readBotToolCredentialsReader(folder)
  const saved = reader.credential(profile.credential)
  if (
    (review && (review.credential !== profile.credential || !review.current() || orders)) ||
    !source ||
    source.app.id !== name ||
    source.orders ||
    (source.environment !== environment && name !== 'alpaca') ||
    (saved ?? reader.oauth(profile.credential))?.url !== source.url ||
    (orders &&
      (!source.app.orders ||
        !saved ||
        !source.app.fields.every((field) => saved.headers[field.key])))
  ) {
    throw new Error('INVESTMENT_VERIFY')
  }
  const url = orders ? connection(source.app, source.environment, true).url : source.url
  const credential = `investment_link_${newBotToolCredentialId()}`
  const server: BotToolServer = { name, url, credential, transport: 'http' }
  const link = { url, source: 'investment', headers: { profile: profile.credential } }
  await addBotTool(home, server, new Map([[credential, link]]), {
    replaceIf: input.replace
      ? (previous) =>
          managedTool(previous)?.id === name &&
          (!review ||
            ('url' in previous &&
              previous.credential === review.link &&
              previous.url === source.url &&
              review.current()))
      : undefined,
    signal
  }).catch(credentialFailure)
  return (await listedBotOwnTools([server], home.folder))[0]!
}
