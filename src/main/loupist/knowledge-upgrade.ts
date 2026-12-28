import { sqlitePath } from '../../shared/filesystem/sqlite-path'
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { UpgradeError, verify } from '../../shared/loupist/upgrade/compatibility'
import formats from '../../shared/loupist/upgrade/formats.json'
import { binaryEnvelope, decodeKnowledgeReply, loadKnowledgeAddon } from './knowledge-addon'
import { pinKnowledgeFile } from './knowledge-files'
import { inspectKnowledgeFiles } from './upgrade/knowledge-layout'
import { planAdoptions } from './world/upgrade'

type Addon = { addonPath: string; addonSha256: string }

function upgradeReply(value: unknown) {
  try {
    return decodeKnowledgeReply(value)
  } catch (cause) {
    throw new UpgradeError('recovery_required', { cause })
  }
}

export async function verifyKnowledgeAddon(addon?: Addon) {
  verify(addon)
  return loadKnowledgeAddon(addon.addonPath, addon.addonSha256)
}

export async function upgradeKnowledgeStage(
  path: string,
  directory: string,
  addon?: Addon,
  profileId = basename(directory)
) {
  const { dispatch, binary } = await verifyKnowledgeAddon(addon)
  const original = inspectKnowledgeFiles(path)
  verify(original && formats.knowledgeInputs.includes(original.version))
  const lease = pinKnowledgeFile(path)
  const session = randomUUID()
  const invoke = (command: object) => upgradeReply(dispatch(JSON.stringify({ session, command })))
  try {
    verify(original.ino === lease.ino)
    const adoptions = planAdoptions(path, directory, profileId, original.version)
    lease.check()
    try {
      verify(invoke({ op: 'upgrade', path: sqlitePath(path) }) === 1)
      const word = new Int32Array(new SharedArrayBuffer(4))
      adoptions.run((data) => {
        const bytes = Buffer.from(JSON.stringify({ session, command: { op: 'adopt', ...data } }))
        verify(upgradeReply(binary(binaryEnvelope(bytes), word)) === 1)
      })
    } finally {
      verify(invoke({ op: 'close' }) === null)
    }
    lease.check()
    adoptions.check()
    const after = inspectKnowledgeFiles(path)
    verify(
      after &&
        after.version === formats.knowledge &&
        after.ino === original.ino &&
        after.dev === original.dev
    )
  } finally {
    lease.close()
  }
}
