import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PE_MACHINE, readPeMachine } from '../../native-build/windows/windows-pe-machine.cjs'
import asar from '@electron/asar'
import issuerIndex from '../../desktop-build/issuer-index.cjs'
import { knowledgeDigest } from '../../native-build/build-knowledge.cjs'
import { resolve7zaPath } from '../../archives/seven-zip/resolve-7za-path.mjs'
import { markerName } from '../loupist-distribution.cjs'
import { parseSevenZipTechnicalListing } from './verify-windows-installer-archive.cjs'

const root = resolve(import.meta.dirname, '../../../..')

export function storeManifest(version) {
  const parts = version.split('.')
  if (
    parts.length !== 3 ||
    parts.every((part) => part === '0') ||
    parts.some((part) => !/^(0|[1-9][0-9]{0,4})$/.test(part) || Number(part) > 65535)
  ) {
    throw new Error('Expected a nonzero three-part release version with 16-bit components')
  }
  return readFileSync(join(import.meta.dirname, 'AppxManifest.xml'), 'utf8').replace(
    '{{version}}',
    `${version}.0`
  )
}

const updaterConfig = /^(?:dev-)?app-update\.ya?ml$/i

export function stampStoreDistribution(resources, version, commit) {
  const path = join(resources, markerName)
  const marker = { channel: 'store', version, commit }
  rmSync(path, { force: true })
  writeFileSync(path, `${JSON.stringify(marker)}\n`, { flag: 'wx' })
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), marker)
  assert(
    !readdirSync(resources).some((name) => updaterConfig.test(name)),
    'Unexpected Store updater config'
  )
  return marker
}

export function verifyDistribution(sevenZip, archive, type, expected) {
  const listing = execFileSync(sevenZip, ['l', type, '-sccUTF-8', '-slt', archive], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  })
  const files = parseSevenZipTechnicalListing(listing)
  assert(
    files.some(({ path }) => path === 'resources/app.asar'),
    'Missing desktop payload'
  )
  assert(
    !files.some(({ path }) => updaterConfig.test(path.split('/').at(-1))),
    'Unexpected updater config'
  )
  assert(
    files.some(({ path }) => path === `resources/${issuerIndex.resource.to}`),
    'Missing issuer index'
  )
  const markers = files.filter(({ path }) => path.split('/').at(-1).toLowerCase() === markerName)
  assert.deepEqual(
    markers.map(({ path }) => path),
    expected ? [`resources/${markerName}`] : []
  )
  if (expected) {
    const bytes = execFileSync(sevenZip, ['e', type, '-so', archive, markers[0].rawPath])
    assert.deepEqual(JSON.parse(bytes), expected)
  }
  console.log(`Verified desktop distribution: ${expected?.channel ?? 'untagged'}`)
}

async function packageStore() {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const manifest = storeManifest(version)
  const dist = join(root, 'dist')
  const unpacked = join(dist, 'win-unpacked')
  const output = join(dist, `Loupist-${version}-x64-store.msix`)
  const commit =
    process.env.GITHUB_SHA ??
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const sevenZip = await resolve7zaPath(root)
  if (process.env.GITHUB_ACTIONS === 'true') {
    const tagged = process.env.GITHUB_REF === `refs/tags/v${version}`
    verifyDistribution(
      sevenZip,
      join(dist, 'Loupist-Windows-x64-setup.exe'),
      '-t7z',
      tagged ? { channel: 'nsis', version, commit } : null
    )
  }
  const temporary = mkdtempSync(join(dist, 'msix-'))
  const stage = join(temporary, 'app')
  try {
    cpSync(unpacked, stage, {
      recursive: true,
      force: false,
      errorOnExist: true,
      filter(path) {
        const stat = lstatSync(path)
        if (!stat.isDirectory() && !stat.isFile()) {
          throw new Error(`Unexpected link or device in Electron payload: ${path}`)
        }
        return true
      }
    })
    const resources = join(stage, 'resources')
    issuerIndex.verifyIssuerResource(resources)
    const marker = stampStoreDistribution(resources, version, commit)
    const addon = join(resources, 'loupist/knowledge.node')
    for (const path of [join(stage, 'Loupist.exe'), addon, join(resources, 'bin/loupist.exe')]) {
      if (readPeMachine(path) !== PE_MACHINE.x64) {
        throw new Error(`Expected x64 PE: ${path}`)
      }
    }
    const app = JSON.parse(asar.extractFile(join(resources, 'app.asar'), 'package.json'))
    if (app.version !== version || app.loupistKnowledgeSha256 !== knowledgeDigest(addon)) {
      throw new Error('Stale Electron payload')
    }
    for (const folder of ['app.asar.unpacked', 'node_modules']) {
      if (!lstatSync(join(resources, folder)).isDirectory()) {
        throw new Error(`Missing ${folder}`)
      }
    }
    cpSync(join(root, 'resources/build/msix'), join(stage, 'Assets'), { recursive: true })
    writeFileSync(join(stage, 'AppxManifest.xml'), manifest, { flag: 'wx' })
    execFileSync('MakeAppx.exe', ['pack', '/o', '/d', stage, '/p', output], { stdio: 'inherit' })
    verifyDistribution(sevenZip, output, '-tzip', marker)
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await packageStore()
}
