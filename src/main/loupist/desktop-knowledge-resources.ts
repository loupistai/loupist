import { atStorageStage } from './storage/stage'
import { knowledgeAddonPath } from '../../shared/loupist/knowledge-addon-path'
import { requireProfilePath } from './profile-path'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import { id } from '../../shared/rpc-contract/loupist-execution-params'
import { getCanonicalUserDataPath } from '../persistence/loading-store/user-data-path'
import type { mainProcessState } from '../startup/main-process-state'
import { requireThat } from './contract'

export async function desktopKnowledgeResources(state: typeof mainProcessState) {
  const active = state.activeOrcaProfile
  const directory = state.store?.getProfileStorageDirectory()
  const profileId = active?.profile.id
  requireThat(
    active &&
      directory &&
      profileId &&
      id.safeParse(profileId).success &&
      active.profile.kind === 'local' &&
      !active.profile.cloud &&
      active.index.activeProfileId === profileId &&
      active.profileDirectory === directory &&
      directory === join(getCanonicalUserDataPath(), 'profiles', profileId),
    'denied'
  )
  await requireProfilePath(directory, 'desktop-knowledge')
  const addon = await desktopKnowledgeAddon().catch((error: unknown) =>
    atStorageStage(error, 'knowledge_addon')
  )
  return { profileId, directory, ...addon }
}

export async function desktopKnowledgeAddon() {
  const resources = process.resourcesPath
  const archive = join(resources, 'app.asar')
  const addonPath = app.isPackaged
    ? join(resources, 'loupist', 'knowledge.node')
    : join(app.getAppPath(), knowledgeAddonPath(process.platform, process.arch))
  const file = await lstat(addonPath)
  requireThat(
    (!app.isPackaged || app.getAppPath() === archive) &&
      file.isFile() &&
      file.nlink === 1 &&
      (process.platform === 'win32' || (file.mode & 0o022) === 0) &&
      (await realpath(addonPath)) === addonPath,
    'unavailable'
  )
  const metadata: unknown = app.isPackaged
    ? JSON.parse(await readFile(join(archive, 'package.json'), 'utf8'))
    : { loupistKnowledgeSha256: process.env.LOUPIST_DEV_KNOWLEDGE_SHA256 }
  requireThat(
    metadata &&
      typeof metadata === 'object' &&
      'loupistKnowledgeSha256' in metadata &&
      typeof metadata.loupistKnowledgeSha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(metadata.loupistKnowledgeSha256),
    'unavailable'
  )
  return { addonPath, addonSha256: metadata.loupistKnowledgeSha256 }
}
