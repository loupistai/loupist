import type { ManagedBotToolInput } from '../../../shared/rpc-contract/bots-tools-params'
import { McpServersError } from '../../mcp-servers/mcp-servers-error'
import { entryById } from '../../mcp-servers/mcp-host-list'
import { mcpHostListFolder } from '../../mcp-servers/mcp-host-list-folder'
import { readBotToolCredentialsReader } from '../../bots/bot-tool-credentials-async'
import { managedTool } from '../../bots/bot-tool-extensions'
import { connections } from './index'

export async function savedProfile(folder: string, id: string, revision: unknown) {
  const { server } = await entryById(folder, id).catch((error: unknown) => {
    if (error instanceof McpServersError && error.code === 'mcp_server_gone') {
      throw new Error('INVESTMENT_STALE')
    }
    throw error
  })
  if (revision !== undefined && revision !== managedTool(server)?.meta?.revision) {
    throw new Error('INVESTMENT_STALE')
  }
  return server
}

// Resolve saved values only on the host, against the exact profile that opened the editor.
export async function profileEdit(input: ManagedBotToolInput) {
  const { editId, revision, keepKeys, keepAccount } = input.options
  if (editId === undefined && revision === undefined && !keepKeys && !keepAccount) {
    return { input }
  }
  const stale = () => new Error('INVESTMENT_STALE')
  if (
    !input.replace ||
    typeof editId !== 'string' ||
    typeof revision !== 'string' ||
    (keepKeys !== undefined && typeof keepKeys !== 'boolean') ||
    (keepAccount !== undefined && typeof keepAccount !== 'boolean')
  ) {
    throw stale()
  }
  const folder = mcpHostListFolder()
  const server = await savedProfile(folder, editId, revision)
  if (
    !('url' in server) ||
    !server.credential?.startsWith('investment_profile_') ||
    server.name !== input.id
  ) {
    throw stale()
  }
  const expected = server.credential
  if (!keepKeys && !keepAccount) {
    return { input, expected }
  }
  const source = connections.get(server.url)
  const saved = (await readBotToolCredentialsReader(folder)).credential(expected)
  if (
    !source ||
    source.app.id !== input.id ||
    source.oauth ||
    saved?.source !== 'investment' ||
    saved.url !== server.url
  ) {
    throw stale()
  }
  const fields = { ...input.fields }
  for (const field of source.app.fields) {
    if (field.visible ? !field.key.endsWith('_ACCOUNT') || !keepAccount : !keepKeys) {
      continue
    }
    if (field.key in fields || !saved.headers[field.key]) {
      throw stale()
    }
    fields[field.key] = saved.headers[field.key]
  }
  return { input: { ...input, fields }, expected }
}
