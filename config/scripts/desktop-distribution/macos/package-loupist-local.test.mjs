import { createHash } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { finished } from 'node:stream/promises'
import asar from '@electron/asar'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createInheritedOrcaIdentityDropBanner } from '../../../build-plugins/inherited-orca-identity-banner'
import runtime from '../../../packaged-runtime-node-modules.cjs'
import { writeArchive } from './mac-local-archive.mjs'
import { copyKnowledge, verifyKnowledge } from './mac-local-resources.mjs'
import {
  assertInternalLinks,
  configureLocalIdentity,
  reserveOutput
} from './package-loupist-local.mjs'

const scratch = []
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mac-local-')))
  scratch.push(root)
  const put = (file, body = 'data') => {
    const target = join(root, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, body, { mode: 0o600 })
    return target
  }
  return { root, put }
}
afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { force: true, recursive: true })
  }
})

const identityDrop = createInheritedOrcaIdentityDropBanner()
const macEntry = `${identityDrop}import { createRequire } from "node:module"
await createRequire(import.meta.url)("./index.js")
`

function archiveFixture() {
  const { root, put } = fixture()
  const worker = 'out/main/loupist-receipts-worker-entry.js'
  const layout = {
    identityDrop,
    entries: ['out/main/index.js', worker],
    unpacked: new Set([worker]),
    chunkPrefix: 'node-'
  }
  put(
    'package.json',
    '{"name":"loupist","version":"1.0.0","productName":"Loupist","main":"./out/main/index.js","scripts":{"start":"invalid"}}'
  )
  put('LICENSE')
  put('NOTICE')
  put('THIRD_PARTY_NOTICES.md')
  for (const name of [
    'icon.png',
    'icon-dev.png',
    'icon-dev-mac.png',
    'licenses/a',
    'notebook/kernel-bridge.py',
    'notification-sounds/a.mp3',
    'tray/a.png',
    'plugins/declarative/a.mjs'
  ]) {
    put(`resources/${name}`)
  }
  const emit = (path, source) => put(`.cache/mac-local/out/${path}`, source)
  emit('main/MAC_LOCAL_ONLY', 'ai.loupist.desktop.local\n')
  emit('main/mac-local.mjs', macEntry)
  emit('main/index.js', `${identityDrop}module.exports = require('./main-runtime.js')\n`)
  emit(
    'main/main-runtime.js',
    `${identityDrop}module.exports = (async () => {
const macLocalBootstrap = { async admitDesktop() {} }
await macLocalBootstrap.admitDesktop();
require("./chunks/main-startup.js")
})()
`
  )
  emit('main/chunks/main-startup.js', 'module.exports=1')
  emit('main/chunks/main-startup.js.map')
  emit('main/chunks/node-worker.js', 'module.exports=2')
  emit('main/loupist-receipts-worker-entry.js', 'require("./chunks/node-worker.js")')
  emit('main/agent-hooks/installation/managed-agent-hook-controls.js')
  for (const file of [
    'browser-extension-preload',
    'browser-guest-preload',
    'browser-offscreen-page-preload',
    'browser-shared-worker-guard-preload',
    'browser-system-dialogs-preload',
    'doc-preview-link-preload',
    'plugin-frame-guest-preload',
    'orca-extension-api',
    'orca-content-script-api'
  ]) {
    emit(`main/${file}.js`)
  }
  emit('preload/index.js')
  for (const page of ['index', 'popout', 'space', 'web-index']) {
    emit(`renderer/${page}.html`, '<script type="module" src="./assets/main.js"></script>')
  }
  emit('renderer/assets/main.js')
  emit('renderer/cmaps/example.bcmap')
  emit('renderer/standard_fonts/example.ttf')
  emit('renderer/wasm/example.wasm')
  emit('main/chunks/kernel-bridge-example.py')
  put('cli-output/cli/index.js', 'require("../shared/runtime.js")')
  put('cli-output/shared/runtime.js', 'module.exports=42')
  for (const file of runtime.CLI_KNOWLEDGE_DATA.filter) {
    put(`crates/loupist-knowledge/data/${file}`, '[]')
  }
  const dest = join(root, 'Resources')
  return {
    root,
    emit,
    worker,
    archive: join(dest, 'app.asar'),
    pack: () => writeArchive(root, dest, layout, join(root, 'cli-output'))
  }
}

describe.skipIf(process.platform === 'win32')('Mac local package boundaries', () => {
  it('round-trips real ASAR metadata and keeps the forked worker closure on disk', async () => {
    const { pack, worker, archive } = archiveFixture()
    const digest = await pack()
    expect(digest).toBe(
      createHash('sha256').update(asar.getRawHeader(archive).headerString).digest('hex')
    )
    expect(JSON.parse(asar.extractFile(archive, 'package.json').toString())).toEqual({
      name: 'loupist',
      version: '1.0.0',
      productName: 'Loupist Local',
      main: './out/main/mac-local.mjs'
    })
    expect(asar.extractFile(archive, 'out/main/mac-local.mjs').toString()).toBe(macEntry)
    expect(JSON.parse(asar.extractFile(archive, 'out/package.json').toString()).type).toBe(
      'commonjs'
    )
    for (const file of ['mac-local.mjs', 'index.js', 'main-runtime.js']) {
      expect(asar.statFile(archive, `out/main/${file}`).unpacked).toBeFalsy()
    }
    expect(asar.listPackage(archive).some((path) => path.endsWith('.map'))).toBe(false)
    expect(readFileSync(join(`${archive}.unpacked`, 'out/cli/index.js'), 'utf8')).toBe(
      'require("../shared/runtime.js")'
    )
    expect(
      readFileSync(
        join(`${archive}.unpacked`, 'crates/loupist-knowledge/data/global_issuers.v1.json'),
        'utf8'
      )
    ).toBe('[]')
    expect(readFileSync(join(`${archive}.unpacked`, 'out/shared/runtime.js'), 'utf8')).toBe(
      'module.exports=42'
    )
    expect(existsSync(join(`${archive}.unpacked`, 'out/main/chunks/main-startup.js'))).toBe(false)
    expect(
      existsSync(join(`${archive}.unpacked`, 'out/main/chunks/kernel-bridge-example.py'))
    ).toBe(true)
    expect(readFileSync(join(`${archive}.unpacked`, worker), 'utf8')).toBe(
      'require("./chunks/node-worker.js")'
    )
    expect(
      readFileSync(join(`${archive}.unpacked`, 'out/main/chunks/node-worker.js'), 'utf8')
    ).toBe('module.exports=2')
  })
  it('refuses a short packed payload even with a complete ASAR header', async () => {
    const { pack } = archiveFixture()
    const write = asar.createPackageFromStreams
    const writer = vi
      .spyOn(asar, 'createPackageFromStreams')
      .mockImplementationOnce(async (file, streams) => {
        const output = await write(file, streams)
        await finished(output)
        truncateSync(file, statSync(file).size - 1)
        return output
      })
    try {
      await expect(pack()).rejects.toThrow(/Incorrect packed ASAR size/)
    } finally {
      writer.mockRestore()
    }
  })
  it('rejects asset paths relative to the original build cache', async () => {
    const { pack, emit } = archiveFixture()
    emit('main/chunks/main-startup.js', 'join(__dirname,"../../../../../resources/icon.png")')
    await expect(pack()).rejects.toThrow(/Unresolved relocated asset/)
  })
  it('refuses to fall back to the CommonJS entry without the awaited main', async () => {
    const { root, pack } = archiveFixture()
    rmSync(join(root, '.cache/mac-local/out/main/mac-local.mjs'))
    await expect(pack()).rejects.toThrow(
      /Missing packed Mac local entry: out\/main\/mac-local\.mjs/
    )
  })
  it('rejects static desktop imports in the awaited Mac entry', async () => {
    const { emit, pack } = archiveFixture()
    emit('main/mac-local.mjs', `import "./chunks/main-startup.js"\n${macEntry}`)
    await expect(pack()).rejects.toThrow(/awaited Mac local bootstrap/)
  })
  it('rejects a desktop require before the runtime awaits admission', async () => {
    const { root, emit, pack } = archiveFixture()
    const runtime = readFileSync(join(root, '.cache/mac-local/out/main/main-runtime.js'), 'utf8')
    emit(
      'main/main-runtime.js',
      runtime.replace('await ', 'require("./chunks/main-startup.js")\nawait ')
    )
    await expect(pack()).rejects.toThrow(/awaited Mac local bootstrap/)
  })
  it('rejects a worker depending on a packed-only chunk', async () => {
    const { pack, emit } = archiveFixture()
    emit('main/loupist-receipts-worker-entry.js', 'require("./chunks/main-startup.js")')
    await expect(pack()).rejects.toThrow(/unpacked entry references missing/)
  })
  it('refuses missing packages even if they are installed in the build checkout', async () => {
    const { pack, emit } = archiveFixture()
    emit('main/chunks/main-startup.js', 'require("vite")')
    await expect(pack()).rejects.toThrow(/without copied node_modules: vite/)
  })
  it.skipIf(process.platform !== 'darwin')(
    'replaces stock archive trust and registration data while preserving worker forks',
    async () => {
      const { root, put } = fixture()
      const info = put(
        'metadata.app/Contents/Info.plist',
        JSON.stringify({
          CFBundleName: 'Loupist',
          CFBundleDisplayName: 'Electron',
          CFBundleIdentifier: 'test.unrelated',
          CFBundleExecutable: 'Electron',
          CFBundleURLTypes: [{}],
          CFBundleDocumentTypes: [{}],
          ElectronAsarIntegrity: { 'Resources/default_app.asar': {} }
        })
      )
      const wire = put(
        'metadata.app/Contents/Frameworks/Electron Framework.framework/Electron Framework',
        Buffer.concat([
          Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'),
          Buffer.from([1, 8]),
          Buffer.from('10110001')
        ])
      )
      await configureLocalIdentity(join(root, 'metadata.app'), '1.0.0', 'f'.repeat(64))
      const xml = readFileSync(info, 'utf8')
      expect(xml).toMatch(/<key>CFBundleName<\/key>\s*<string>Loupist Local<\/string>/)
      expect(xml).toMatch(/<key>CFBundleDisplayName<\/key>\s*<string>Loupist<\/string>/)
      expect(xml).toMatch(/<key>CFBundleExecutable<\/key>\s*<string>Loupist<\/string>/)
      expect(xml).toMatch(
        /<key>CFBundleIdentifier<\/key>\s*<string>ai\.loupist\.desktop\.local<\/string>/
      )
      expect(xml).toContain('<key>Resources/app.asar</key>')
      expect(xml).toContain(`<string>${'f'.repeat(64)}</string>`)
      expect(xml).not.toMatch(/default_app|CFBundleURLTypes|CFBundleDocumentTypes/)
      expect(readFileSync(wire).subarray(-8).toString()).toBe('10001101')
    }
  )
  it('refuses an existing directory and links back to the build host', () => {
    const { root, put } = fixture()
    const output = join(root, 'local')
    const app = reserveOutput(output)
    const file = put('local/Loupist.app/Contents/original', 'unchanged')
    expect(() => reserveOutput(output)).toThrow(/EEXIST/)
    expect(readFileSync(file, 'utf8')).toBe('unchanged')
    symlinkSync(root, join(app, 'escape'))
    expect(() => assertInternalLinks(app)).toThrow(/escapes/)
  })
  it('binds protected knowledge bytes to an independent pin without sharing the inode', () => {
    const { root, put } = fixture()
    const addon = put(`.cache/knowledge/darwin-${process.arch}/knowledge.node`, 'abc')
    const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    const resources = join(root, 'Resources')
    mkdirSync(resources)
    expect(() => copyKnowledge(root, resources)).toThrow(/pinned/)
    const target = copyKnowledge(root, resources, digest)
    writeFileSync(addon, 'new')
    verifyKnowledge(target, digest)
    expect(() => verifyKnowledge(addon, digest)).toThrow(/pinned/)
    linkSync(target, join(root, 'second'))
    expect(() => verifyKnowledge(target, digest)).toThrow(/pinned/)
  })
})
