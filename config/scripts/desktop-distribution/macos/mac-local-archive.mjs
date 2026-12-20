import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, posix } from 'node:path'
import { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import asar from '@electron/asar'
import ts from 'typescript-api'
import runtime from '../../../packaged-runtime-node-modules.cjs'
import chunks from '../runtime-verification/verify-packaged-main-chunks.cjs'
import imports from '../../runtime-verification/packaged-main/packaged-main-bare-imports.cjs'

export const bundleId = 'ai.loupist.desktop.local'
// Electron uses this private name before ready. The displayed name switches at ready.
export const productName = 'Loupist Local'
const macMain = 'out/main/mac-local.mjs'
const pages = ['index', 'popout', 'space', 'web-index']

export async function mainLayout(root) {
  const { runnerImport } = await import('vite')
  const load = async (name) =>
    (await runnerImport(join(root, 'config/build-plugins', `${name}.ts`))).module
  const { MAIN_BUILD_ENTRY_POINTS } = await load('main-build-entry-points')
  const { UNPACKED_MAIN_ENTRY_NAMES, UNPACKED_CHUNK_PREFIX } = await load('main-chunk-entry-groups')
  const { createInheritedOrcaIdentityDropBanner } = await load('inherited-orca-identity-banner')
  return {
    identityDrop: createInheritedOrcaIdentityDropBanner(),
    entries: Object.keys(MAIN_BUILD_ENTRY_POINTS).map((name) => `out/main/${name}.js`),
    unpacked: new Set(UNPACKED_MAIN_ENTRY_NAMES.map((name) => `out/main/${name}.js`)),
    chunkPrefix: UNPACKED_CHUNK_PREFIX
  }
}

function generated(path, value, unpacked = false) {
  const bytes = Buffer.from(JSON.stringify(value))
  return {
    path,
    type: 'file',
    stat: { size: bytes.length, mode: 0o644 },
    unpacked,
    streamGenerator: () => Readable.from([bytes])
  }
}

function verifyPages(files, read) {
  for (const page of pages) {
    const html = read(`out/renderer/${page}.html`)
    const links = [...html.matchAll(/<(script|link)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gi)]
    if (!links.some(([, tag]) => tag === 'script')) {
      throw new Error(`No renderer script for ${page}`)
    }
    for (const [, , url] of links) {
      const asset = posix.join('out/renderer', url.split(/[?#]/)[0])
      if (
        (!url.startsWith('./') && !url.startsWith('assets/')) ||
        !asset.startsWith('out/renderer/') ||
        !files.has(asset)
      ) {
        throw new Error(`Missing renderer asset: ${url}`)
      }
    }
  }
}

function awaitsAdmission(source, drop) {
  const prefix = `${drop}module.exports = (async () => {\n`
  const admission = source.indexOf('\nawait macLocalBootstrap.admitDesktop();\n')
  if (!source.startsWith(prefix) || admission < prefix.length || !source.endsWith('\n})()\n')) {
    return false
  }
  // Only the bundled bootstrap declaration may precede admission, never a desktop import.
  const prelude = ts.createSourceFile(
    'bootstrap.js',
    source.slice(prefix.length, admission),
    ts.ScriptTarget.Latest
  )
  const [statement] = prelude.statements
  return (
    !prelude.parseDiagnostics.length &&
    prelude.statements.length === 1 &&
    ts.isVariableStatement(statement) &&
    statement.declarationList.declarations.length === 1 &&
    statement.declarationList.declarations[0].name.getText(prelude) === 'macLocalBootstrap'
  )
}

function verifyBootstrap(archive, files, read, drop) {
  for (const path of [macMain, 'out/main/index.js', 'out/main/main-runtime.js']) {
    if (!files.has(path) || asar.statFile(archive, path).unpacked) {
      throw new Error(`Missing packed Mac local entry: ${path}`)
    }
  }
  const manifest = JSON.parse(read('package.json'))
  if (
    manifest.productName !== productName ||
    manifest.main !== `./${macMain}` ||
    JSON.parse(read('out/package.json')).type !== 'commonjs' ||
    files.has('out/main/package.json') ||
    read('out/main/MAC_LOCAL_ONLY') !== `${bundleId}\n` ||
    read(macMain) !==
      `${drop}import { createRequire } from "node:module"\nawait createRequire(import.meta.url)("./index.js")\n` ||
    read('out/main/index.js') !== `${drop}module.exports = require('./main-runtime.js')\n` ||
    !awaitsAdmission(read('out/main/main-runtime.js'), drop)
  ) {
    throw new Error('Expected the awaited Mac local bootstrap')
  }
}

function verifyArchive(resources, streams, layout) {
  const archive = join(resources, 'app.asar')
  const { headerSize, headerString } = asar.getRawHeader(archive)
  // The eight-byte size pickle precedes the header. Its entries can outlive a short payload.
  let expectedSize = 8 + headerSize
  const files = new Set(streams.map((s) => s.path))
  const read = (path) => asar.extractFile(archive, path).toString('utf8')
  for (const { path, stat, unpacked } of streams) {
    const entry = asar.statFile(archive, path)
    if (
      entry.size !== stat.size ||
      Boolean(entry.unpacked) !== unpacked ||
      (unpacked && lstatSync(join(`${archive}.unpacked`, path)).size !== stat.size)
    ) {
      throw new Error(`Incorrect ASAR layout: ${path}`)
    }
    if (!unpacked) {
      expectedSize += stat.size
    }
  }
  const actual = lstatSync(archive)
  if (!actual.isFile() || actual.size !== expectedSize) {
    throw new Error(
      `Incorrect packed ASAR size: ${archive} expected ${expectedSize}, got ${actual.size}`
    )
  }
  verifyBootstrap(archive, files, read, layout.identityDrop)
  for (const file of [
    ...layout.entries,
    ...layout.unpacked,
    'out/main/browser-extension-preload.js',
    'out/main/browser-guest-preload.js',
    'out/main/browser-offscreen-page-preload.js',
    'out/main/browser-shared-worker-guard-preload.js',
    'out/main/browser-system-dialogs-preload.js',
    'out/main/doc-preview-link-preload.js',
    'out/main/plugin-frame-guest-preload.js',
    'out/main/orca-extension-api.js',
    'out/main/orca-content-script-api.js',
    'out/preload/index.js'
  ]) {
    if (!files.has(file) || !asar.statFile(archive, file).size) {
      throw new Error(`Missing desktop output: ${file}`)
    }
  }
  verifyPages(files, read)
  for (const [dir, extension] of [
    ['cmaps', /\.bcmap$/],
    ['standard_fonts', /\.(?:pfb|ttf)$/],
    ['wasm', /\.wasm$/]
  ]) {
    if (
      !streams.some(
        (entry) =>
          entry.path.startsWith(`out/renderer/${dir}/`) &&
          extension.test(entry.path) &&
          entry.stat.size > 0
      )
    ) {
      throw new Error(`Missing PDF assets: ${dir}`)
    }
  }
  for (const file of files) {
    if (!file.startsWith('out/main/') || !file.endsWith('.js')) {
      continue
    }
    const source = read(file)
    // electron-vite normally makes ?asset paths relative to the deeper build directory.
    for (const [, asset] of source.matchAll(
      /["'`]((?:\.\.\/)+resources\/[^"'`]+\.(?:png|mp3|py))["'`]/g
    )) {
      if (!files.has(posix.join(posix.dirname(file), asset))) {
        throw new Error(`Unresolved relocated asset in ${file}: ${asset}`)
      }
    }
    const missing = imports.missingBareImports(source, file, (specifier) => {
      if (!specifier.startsWith('.')) {
        return false
      }
      const base = posix.join(posix.dirname(file), specifier)
      return ![base, `${base}.js`, `${base}/index.js`].some((candidate) => files.has(candidate))
    })
    if (missing.length) {
      throw new Error(`Missing dependency of ${file}: ${missing.join(', ')}`)
    }
  }
  runtime.verifyPackagedMainRuntimeDeps(resources, asar)
  chunks.verifyPackagedMainChunks(resources)
  return createHash('sha256').update(headerString).digest('hex')
}

export async function writeArchive(root, resources, layout, cliOutput, knowledgeSha256) {
  const { name, version, author, homepage } = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8')
  )
  const streams = [
    generated('package.json', {
      name,
      version,
      author,
      homepage,
      productName,
      main: `./${macMain}`,
      loupistKnowledgeSha256: knowledgeSha256
    }),
    generated('out/package.json', { type: 'commonjs', version }, true)
  ]
  function collect(source, path, nodeOnly = false) {
    const stat = lstatSync(source)
    if (stat.isDirectory()) {
      for (const child of readdirSync(source).sort()) {
        if (child === '.vite' || child.endsWith('.map')) {
          continue
        }
        if (
          child.startsWith('.') ||
          child === 'node_modules' ||
          /\.(?:sqlite3?|db)(?:-.+)?$|\.test\.js$/i.test(child)
        ) {
          throw new Error(`Unexpected file in desktop output: ${child}`)
        }
        collect(join(source, child), `${path}/${child}`, nodeOnly)
      }
      return
    }
    if (!stat.isFile()) {
      throw new Error(`Expected a regular desktop file: ${source}`)
    }
    const unpacked =
      nodeOnly ||
      path.startsWith('out/renderer/') ||
      path.startsWith('resources/') ||
      layout.unpacked.has(path) ||
      path.startsWith(`out/main/chunks/${layout.chunkPrefix}`) ||
      (path.startsWith('out/main/') &&
        !path.endsWith('.js') &&
        path !== macMain &&
        path !== 'out/main/MAC_LOCAL_ONLY')
    streams.push({
      type: 'file',
      path,
      stat,
      unpacked,
      streamGenerator: () => createReadStream(source)
    })
  }
  for (const dir of ['main', 'preload', 'renderer']) {
    collect(join(root, '.cache/mac-local/out', dir), `out/${dir}`)
  }
  // Electron Vite already emitted the CLI's main-process imports and worker entries.
  for (const dir of ['cli', 'shared']) {
    collect(join(cliOutput, dir), `out/${dir}`, true)
  }
  const data = runtime.CLI_KNOWLEDGE_DATA
  for (const file of data.filter) {
    collect(join(root, data.from, file), `${data.to}/${file}`, true)
  }
  for (const resource of [
    'icon.png',
    'icon-dev.png',
    'icon-dev-mac.png',
    'licenses',
    'notebook',
    'notification-sounds',
    'tray',
    'plugins/declarative'
  ]) {
    collect(join(root, 'resources', resource), `resources/${resource}`)
  }
  for (const name of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) {
    collect(join(root, name), name)
  }
  await finished(await asar.createPackageFromStreams(join(resources, 'app.asar'), streams))
  return verifyArchive(resources, streams, layout)
}
