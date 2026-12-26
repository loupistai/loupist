import { profileEdit, savedProfile } from './profile-edit'
import { randomUUID } from 'node:crypto'
import type { McpServerWorkspaces } from '../../../shared/mcp-servers/mcp-servers'
import { changeHostEntries, storedView, nameTaken } from '../../mcp-servers/mcp-host-list'
import { mcpHostListFolder } from '../../mcp-servers/mcp-host-list-folder'
import { readBotToolCredentialsReader } from '../../bots/bot-tool-credentials-async'
import type { BotToolServer } from '../../../shared/bot-tools'
import { hasBrokerAccount, investmentFieldValue } from '../../../shared/loupist/investment-fields'
import { INVESTMENT_APPS } from '../../../shared/loupist/investment-apps'
import type { ManagedBotToolInput } from '../../../shared/rpc-contract/bots-tools-params'
import { newBotToolCredentialId } from '../../bots/bot-tool-credentials'
import { managedTool } from '../../bots/bot-tool-extensions'
import { listedBotOwnTools, type BotToolNewCredential } from '../../bots/bot-tools-file'
import { addBotTool, botToolNameTaken, type BotToolsHome } from '../../bots/bot-tools-host'
import { connection, connections, eligibleInvestmentBot, type Connection } from './index'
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
  const fields: Record<string, string> = {}
  const invalid = () => new Error('INVESTMENT_VERIFY')
  if (
    !app ||
    (environment !== 'live' && environment !== 'paper') ||
    typeof orders !== 'boolean' ||
    (orders && !app.orders) ||
    (environment === 'paper' && app.trading !== 'both' && app.trading !== 'paper')
  ) {
    throw invalid()
  }
  if (Object.keys(input.fields).some((k) => !app.fields.some((field) => field.key === k))) {
    throw invalid()
  }
  for (const field of app.fields) {
    const value = investmentFieldValue(app, field, input.fields, orders)
    if (value === undefined) {
      if (field.optional && field.account) {
        throw new Error('INVESTMENT_ACCOUNT')
      }
      throw invalid()
    }
    if (value) {
      fields[field.key] = value
    }
  }
  const c = connection(
    app,
    app.trading === 'paper' ? 'paper' : environment,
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
  const account = source.app.fields.find((field) => field.account)?.key
  if (account) {
    const scope = source.app.broker?.accountScopeKey
    return (
      !!previous[account] &&
      previous[account] === next.fields[account] &&
      (!scope || (!!previous[scope] && previous[scope] === next.fields[scope]))
    )
  }
  return !source.app.orders
}

export async function registerProfile(
  input: ManagedBotToolInput,
  workspaces?: McpServerWorkspaces,
  signal?: AbortSignal,
  rotation?: {
    expected: string
    credential: string
    source: Connection
    previous: Record<string, string>
  }
) {
  const edit = await profileEdit(input)
  const { c, fields } = parseSetup(edit.input)
  if (
    rotation &&
    ((edit.expected && rotation.expected !== edit.expected) ||
      !matchingReadAccount(rotation.source, rotation.previous, { c, fields }))
  ) {
    throw new Error('INVESTMENT_VERIFY')
  }
  if (!c.oauth) {
    const timeout = AbortSignal.timeout(c.app.kind === 'builtin' ? 15_000 : 25_000)
    try {
      await verify(c, fields, signal ? AbortSignal.any([timeout, signal]) : timeout)
      timeout.throwIfAborted()
    } catch (error) {
      if (timeout.aborted) {
        throw new VerificationError('NETWORK')
      }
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
  const expected = rotation?.expected ?? edit.expected
  await changeHostEntries(
    folder,
    (entries) => {
      signal?.throwIfAborted()
      const previous = entries.find((e) => e.server.name === name)
      if (input.replace) {
        if (
          !previous ||
          managedTool(previous.server)?.id !== name ||
          (edit.expected && previous.id !== input.options.editId) ||
          (expected && (!('url' in previous.server) || previous.server.credential !== expected))
        ) {
          throw new Error('INVESTMENT_STALE')
        }
        id = previous.id
        return entries.map((e) => (e === previous ? { ...e, server } : e))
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

async function listedTool(server: BotToolServer, folder: string) {
  const [tool] = await listedBotOwnTools([server], folder)
  if (!tool) {
    throw new Error('INVESTMENT_STALE')
  }
  return tool
}

export async function addInvestmentApp(
  home: BotToolsHome,
  input: ManagedBotToolInput,
  desktop: boolean,
  signal?: AbortSignal,
  review?: { credential: string; link?: string; url?: string; current: () => boolean }
) {
  const { environment, orders, profileId } = input.options
  if (!(await eligibleInvestmentBot(home.botId))) {
    throw new Error('INVESTMENT_AUDIENCE')
  }
  const name = input.id
  if (typeof orders !== 'boolean' || (orders && environment === 'live' && !desktop)) {
    throw new Error('INVESTMENT_VERIFY')
  }
  if (typeof profileId !== 'string') {
    if (input.options.revision !== undefined) {
      throw new Error('INVESTMENT_STALE')
    }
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
      return listedTool(server, home.folder)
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
            undefined,
            signal
          )
        ).id
  const profile = await savedProfile(folder, id, input.options.revision)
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
    (source.environment !== environment && source.app.trading !== 'paper') ||
    (saved ?? reader.oauth(profile.credential))?.url !== source.url ||
    (orders && (!source.app.orders || !saved))
  ) {
    throw new Error('INVESTMENT_VERIFY')
  }
  if (orders && saved && !hasBrokerAccount(source.app, saved.headers)) {
    throw new Error(
      source.app.fields.some((field) => field.account) ? 'INVESTMENT_ACCOUNT' : 'INVESTMENT_VERIFY'
    )
  }
  if (!(await eligibleInvestmentBot(home.botId))) {
    throw new Error('INVESTMENT_AUDIENCE')
  }
  const url =
    orders === source.orders ? source.url : connection(source.app, source.environment, orders).url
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
              previous.url === review.url &&
              review.current()))
      : undefined,
    signal
  }).catch(credentialFailure)
  return listedTool(server, home.folder)
}
