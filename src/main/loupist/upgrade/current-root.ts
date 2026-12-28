import { lstat, open, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  checkLedger,
  indexFile,
  profileKey,
  scopeKey,
  upgradeDirectory,
  verify
} from '../../../shared/loupist/upgrade/compatibility'
import formats from '../../../shared/loupist/upgrade/formats.json'
import {
  checkEntry,
  record,
  databaseHeader,
  databases,
  stores
} from '../../../shared/loupist/upgrade/inventory-checks'

async function entry(path: string, directory = false) {
  const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error
    }
  })
  if (file) {
    checkEntry(file, directory)
  }
  return file
}

async function list(path: string) {
  return (await entry(path, true)) ? readdir(path) : []
}

async function metadata(path: string) {
  const file = await entry(path)
  if (!file) {
    return
  }
  verify(file.size <= 64 * 1024)
  const value: unknown = JSON.parse(await readFile(path, 'utf8'))
  verify(record(value))
  return value
}

async function currentDatabase(dir: string, kind: keyof typeof databases) {
  const [name, application] = databases[kind]
  const path = join(dir, name)
  const [file, ...sidecars] = await Promise.all(
    ['', '-wal', '-shm', '-journal'].map((ext) => entry(path + ext))
  )
  verify(!sidecars.some(Boolean))
  if (!file) {
    return false
  }
  const fd = await open(path, 'r')
  try {
    const header = Buffer.alloc(100)
    const { bytesRead } = await fd.read(header, 0, header.length, 0)
    const parsed = databaseHeader(header, bytesRead)
    verify(parsed.version === formats[kind] && parsed.application === application)
    return true
  } finally {
    await fd.close()
  }
}

async function currentProfile(dir: string) {
  const names = await list(dir)
  verify(!names.some((name) => /^aie($|-)/i.test(name)))
  await Promise.all(
    ['loupist', 'loupist-asset-cache', 'loupist-watchlists'].map((name) =>
      entry(join(dir, name), true)
    )
  )
  // A failed sibling must not leave raw header descriptors closing during SQLite fallback.
  const checked = await Promise.allSettled(stores.map((kind) => currentDatabase(dir, kind)))
  const present = new Set(
    stores.filter((_, index) => {
      const row = checked[index]
      verify(row.status === 'fulfilled')
      return row.value
    })
  )
  verify(present.has('core') || !(await entry(join(dir, 'orca-data.json'))))
  const data = join(dir, 'loupist')
  if (!present.has('investment')) {
    verify(
      !present.has('knowledge') &&
        !(await entry(join(dir, 'charts-v1.sqlite'))) &&
        !(await list(join(dir, 'loupist-watchlists'))).length &&
        !(await list(data)).length
    )
    return
  }
  const lens = join(data, 'lens')
  const scopes = await list(lens)
  verify(scopes.length <= 16)
  await Promise.all(
    scopes.map(async (scope) => {
      const library = join(lens, scope)
      verify(scopeKey.test(scope) && (await entry(library, true)))
      const manifest = await metadata(join(library, 'manifest.json'))
      verify(
        manifest &&
          manifest.format === `loupist.lens.v${formats.lens}` &&
          manifest.generation === formats.generation &&
          manifest.minReader === formats.lens
      )
    })
  )
}

// Only admit an empty or single, clean profile here. The inventory worker decides everything else.
export async function isCurrentRoot(root: string, lock: string, nonce: string) {
  async function owned() {
    const owner = await metadata(lock)
    verify(owner && owner.nonce === nonce && owner.pid === process.pid)
  }
  try {
    await owned()
    const control = join(root, upgradeDirectory)
    await entry(control, true)
    verify(!(await entry(join(control, 'active.json'))))
    const ledger = await metadata(join(control, 'current.json'))
    if (ledger) {
      checkLedger(ledger)
      const sessions = join(control, 'sessions')
      verify(await entry(sessions, true))
      const session = join(sessions, String(ledger.session))
      verify(await entry(session, true))
      const receipt = await metadata(join(session, 'complete.json'))
      verify(receipt && receipt.id === ledger.session && receipt.planDigest === ledger.planDigest)
    }
    const [index, backup, profiles, moves, legacy] = await Promise.all([
      metadata(join(root, indexFile)),
      metadata(join(root, `${indexFile}.bak`)),
      list(join(root, 'profiles')),
      list(join(root, 'profile-move-intents')),
      entry(join(root, 'orca-data.json'))
    ])
    verify(!moves.length && !legacy)
    if (!index) {
      verify(!backup && !ledger && !profiles.length)
    } else {
      for (const copy of [index, backup]) {
        if (!copy) {
          continue
        }
        verify(
          copy.schemaVersion === formats.index &&
            copy.generation === formats.generation &&
            copy.upgradeSession === ledger?.session &&
            Array.isArray(copy.profiles) &&
            copy.profiles.length === 1
        )
        const profile: unknown = copy.profiles[0]
        verify(
          record(profile) &&
            typeof profile.id === 'string' &&
            profileKey.test(profile.id) &&
            Number.isSafeInteger(profile.createdAt) &&
            copy.activeProfileId === profile.id &&
            profiles.length === 1 &&
            profiles[0] === profile.id
        )
      }
      await currentProfile(join(root, 'profiles', profiles[0]))
    }
    await owned()
    return true
  } catch {
    return false
  }
}
