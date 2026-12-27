import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, afterEach } from 'vitest'
import { setAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import type { BotToolServer } from '../../../shared/bot-tools'
import { removeTreeSync } from '../../../shared/file-write/windows-transient-lock-removal'
import { _resetSecretStoreForTests } from '../../../shared/secure-storage/secret-store'
import { useBotToolCredentialsRoot as setCredentialRoot } from '../../bots/bot-tool-credentials'
import { botToolRelay } from '../../bots/tool-relay/bot-tool-relay'
import { installFakeSealingStore } from '../../bots/tool-relay/bot-tool-relay.test-fixtures'
import { setMainHttpClient } from '../../network/http-client'
import { initOrcaProfilePaths } from '../../orca-profiles/profile-storage-paths'
import { bindInvestmentAudience } from './index'

let root: string
function home(botId: string) {
  const folder = join(root, botId)
  mkdirSync(folder, { recursive: true })
  return {
    botId,
    agent: 'pi' as const,
    folder,
    signInFolder: join(folder, 'signin'),
    otherBotFolders: []
  }
}
const key = 'K'.repeat(40)
const options = { environment: 'live', orders: false }
const dart = { provider: 'investment', id: 'dart', fields: { DART_API_KEY: key }, options }
function http(server: BotToolServer) {
  if (!('url' in server)) {
    throw new Error('Unexpected transport')
  }
  return server
}
export { root, home, key, options, dart, http }
export function installInvestmentProfileFixture() {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'investment-profile-'))
    setAppEnvironment({
      getPath: () => root,
      getAppPath: () => root,
      getVersion: () => '0',
      isPackaged: () => true,
      getCliLauncherPath: () => null,
      onWillQuit: () => {},
      exit: () => {},
      getAppMetrics: () => []
    })
    initOrcaProfilePaths()
    setCredentialRoot(join(root, 'creds'))
    installFakeSealingStore()
    bindInvestmentAudience((bot, session) =>
      !session || session === `private-${bot}` ? 'allowed' : 'nonprivate-bot'
    )
    setMainHttpClient({
      proxySession: () => null,
      fetch: async (url) =>
        Response.json({ status: '000', url, list: ['filing'], filings: { recent: { form: [] } } })
    })
  })
  afterEach(() => {
    bindInvestmentAudience()
    botToolRelay.close()
    setMainHttpClient(null)
    setCredentialRoot(null)
    _resetSecretStoreForTests()
    removeTreeSync(root)
  })
}
