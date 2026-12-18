import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse, stringify } from 'yaml'
import { createUpdateManifestReleaseInfo } from '../../release/publication/update-manifest-release-info.cjs'
import { markerName } from '../loupist-distribution.cjs'

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function verifyUpdateResources(app, version, commit) {
  const root = lstatSync(app)
  assert(root.isDirectory() && root.mode & 0o200, `ShipIt needs an owner-writable bundle at ${app}`)
  for (const entry of readdirSync(app, { recursive: true, withFileTypes: true })) {
    if (!entry.isSymbolicLink()) {
      const path = join(entry.parentPath, entry.name)
      assert(lstatSync(path).mode & 0o200, `ShipIt cannot remove quarantine from ${path}`)
    }
  }
  const resources = join(app, 'Contents', 'Resources')
  const marker = readJson(join(resources, markerName))
  assert.deepEqual(marker, { channel: 'mac', version, commit })
  const build = readJson(join(resources, 'orca-local-build.json'))
  assert.equal(build.version, version)
  assert.equal(build.commit, commit)
  assert.equal(build.architecture, 'arm64')
  assert.equal(build.platform, 'darwin')
  assert.equal(
    build.daemonProtocolVersion,
    createUpdateManifestReleaseInfo().vendor.daemonProtocolVersion
  )
  assert.deepEqual(parse(readFileSync(join(resources, 'app-update.yml'), 'utf8')), {
    provider: 'generic',
    url: 'https://github.com/loupistai/loupist/releases/latest/download/',
    updaterCacheDirName: 'loupist-updater',
    useMultipleRangeRequest: false
  })
}

export async function updateManifest(zip, version) {
  const path = basename(zip)
  const size = statSync(zip).size
  assert.equal(path, `Loupist-${version}-macOS-arm64.zip`)
  assert(size > 0)
  const hash = createHash('sha512')
  for await (const bytes of createReadStream(zip)) {
    hash.update(bytes)
  }
  const sha512 = hash.digest('base64')
  return {
    version,
    releaseDate: new Date().toISOString(),
    ...createUpdateManifestReleaseInfo(),
    files: [{ url: path, size, sha512 }],
    path,
    sha512
  }
}

async function packageUpdate(app, dist) {
  const { version } = readJson(resolve(import.meta.dirname, '../../../../package.json'))
  const commit = process.env.GITHUB_SHA
  assert.match(version, /^\d+\.\d+\.\d+$/)
  assert.match(commit, /^[a-f0-9]{40}$/)
  assert.equal(process.env.GITHUB_REF, `refs/tags/v${version}`)
  assert.equal(basename(app), 'Loupist.app')
  verifyUpdateResources(app, version, commit)

  const zip = join(dist, `Loupist-${version}-macOS-arm64.zip`)
  const manifest = join(dist, 'latest-mac.yml')
  assert(!existsSync(zip), 'Refusing to reuse an existing Mac update archive')
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip])
  const info = await updateManifest(zip, version)
  writeFileSync(manifest, stringify(info, { lineWidth: 0 }), { flag: 'wx' })
  execFileSync(
    process.execPath,
    [join(import.meta.dirname, 'gate-mac-update-manifests.mjs'), dist],
    {
      stdio: 'inherit'
    }
  )
  assert.deepEqual(parse(readFileSync(manifest, 'utf8')), {
    ...info,
    minimumSystemVersion: '22.5.0'
  })

  const extracted = join(dist, 'extracted-update')
  assert(!existsSync(extracted), 'Refusing to reuse an existing Mac extraction')
  execFileSync('/usr/bin/ditto', ['-x', '-k', zip, extracted])
  verifyUpdateResources(join(extracted, 'Loupist.app'), version, commit)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await packageUpdate(resolve(process.argv[2]), process.cwd())
}
