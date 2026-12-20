import { execFileSync } from 'node:child_process'
import {
  constants,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { flipFuses, FuseVersion, FuseV1Options, getCurrentFuseWire } from '@electron/fuses'
import runtime from '../../../packaged-runtime-node-modules.cjs'
import { buildCli } from '../../cli-build/build-cli.mjs'
import skills from '../../runtime-verification/skills-cli/verify-skills-cli-runtime.cjs'
import { finalizePackagedSessionBundles } from '../../skills/bundle-generation/generate-bundled-skill-guides.mjs'
import { verifyPreloadOutput } from '../../desktop-build/output-contracts/preload-output-contract.mjs'
import { verifyProductionTestSeamsInTarget } from '../../desktop-build/output-contracts/verify-production-test-seams.mjs'
import uuid from './macos-executable-uuid.cjs'
import folders from './macos-folder-usage-descriptions.cjs'
import { bundleId, mainLayout, productName, writeArchive } from './mac-local-archive.mjs'
import {
  buildLocalHelpers,
  copyKnowledge,
  copyLocalResources,
  localBinaries,
  verifyKnowledge
} from './mac-local-resources.mjs'

const root = resolve(import.meta.dirname, '../../../..')
const executable = 'Loupist'
const arch = process.arch === 'x64' ? 'x86_64' : process.arch
const fuseOptions = {
  // The isolated Parcel watcher and plugin host still fork this bundled runtime.
  [FuseV1Options.RunAsNode]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true
}

export function reserveOutput(path) {
  if (
    !path ||
    !isAbsolute(path) ||
    path !== resolve(path) ||
    realpathSync(dirname(path)) !== dirname(path) ||
    /(^|\/)Applications(\/|$)|\.app(\/|$)/i.test(path)
  ) {
    throw new Error(
      'Use a new absolute private output directory outside Applications and app bundles'
    )
  }
  mkdirSync(path, { mode: 0o700 })
  return join(path, `${executable}.app`)
}

function isInternalLink(app, path) {
  const link = readlinkSync(path)
  if (isAbsolute(link) || !resolve(dirname(path), link).startsWith(app + sep)) {
    return false
  }
  const target = realpathSync(path)
  if (!target.startsWith(app + sep) || path.startsWith(target + sep)) {
    return false
  }
  const stat = lstatSync(target)
  return stat.isFile() || stat.isDirectory()
}

export function assertInternalLinks(app) {
  // Bun's recursive readdir can descend through a link before we validate it.
  const pending = [app]
  while (pending.length) {
    const path = pending.pop()
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      for (const child of readdirSync(path)) {
        pending.push(join(path, child))
      }
    } else if (stat.isSymbolicLink() && !isInternalLink(app, path)) {
      throw new Error(`Link escapes the application: ${path}`)
    }
  }
}

function plist(file) {
  return JSON.parse(
    execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' })
  )
}

function writePlist(file, fields) {
  const previous = plist(file)
  for (const key of [
    'CFBundleURLTypes',
    'CFBundleDocumentTypes',
    'UTExportedTypeDeclarations',
    'UTImportedTypeDeclarations'
  ]) {
    delete previous[key]
  }
  const xml = execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '-'], {
    input: JSON.stringify({ ...previous, ...fields })
  })
  writeFileSync(file, xml)
  execFileSync('/usr/bin/plutil', ['-lint', file])
}

function checkBinary(path) {
  const file = lstatSync(path)
  if (!file.isFile() || (!/\.(node|dylib)$/.test(path) && !(file.mode & 0o100))) {
    throw new Error(`Invalid native binary: ${path}`)
  }
  execFileSync('/usr/bin/lipo', [path, '-verify_arch', arch])
}

function sign(path) {
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', path], {
    stdio: 'inherit'
  })
}

function configureHelpers(frameworks, version) {
  // Electron locates helpers by CFBundleName, which differs from the executable name.
  for (const role of ['', 'Renderer', 'GPU', 'Plugin']) {
    const suffix = ` Helper${role ? ` (${role})` : ''}`
    const name = productName + suffix
    const helper = join(frameworks, `${name}.app`)
    renameSync(join(frameworks, `Electron${suffix}.app`), helper)
    const mac = join(helper, 'Contents/MacOS')
    renameSync(join(mac, `Electron${suffix}`), join(mac, name))
    checkBinary(join(mac, name))
    writePlist(join(helper, 'Contents/Info.plist'), {
      ...folders.MACOS_FOLDER_USAGE_DESCRIPTIONS,
      CFBundleName: name,
      CFBundleDisplayName: executable,
      CFBundleExecutable: name,
      CFBundleVersion: version,
      CFBundleIdentifier: `${bundleId}.helper${role ? `.${role.toLowerCase()}` : ''}`
    })
    sign(helper)
  }
}

export async function configureLocalIdentity(app, version, hash) {
  const contents = join(app, 'Contents')
  const info = join(contents, 'Info.plist')
  const identity = {
    CFBundleIdentifier: bundleId,
    CFBundleExecutable: executable,
    CFBundleName: productName,
    CFBundleDisplayName: executable
  }
  writePlist(info, {
    ...folders.MACOS_FOLDER_USAGE_DESCRIPTIONS,
    ...identity,
    CFBundleIconFile: 'Loupist.icns',
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    LSMinimumSystemVersion: '13.4',
    ElectronAsarIntegrity: { 'Resources/app.asar': { algorithm: 'SHA256', hash } }
  })
  await flipFuses(app, { version: FuseVersion.V1, ...fuseOptions })
  const wire = await getCurrentFuseWire(app)
  for (const [key, value] of Object.entries(fuseOptions)) {
    if (wire[key] !== (value ? 0x31 : 0x30)) {
      throw new Error(`Incorrect Electron fuse: ${FuseV1Options[key]}`)
    }
  }
  return { info, identity }
}

async function seal(app, version, hash, knowledge, digest) {
  const contents = join(app, 'Contents')
  const mac = join(contents, 'MacOS')
  const frameworks = join(contents, 'Frameworks')
  const binary = join(mac, executable)
  renameSync(join(mac, 'Electron'), binary)
  checkBinary(binary)
  const bytes = readFileSync(binary)
  uuid.rewriteMachOUuids(bytes, bundleId, executable)
  writeFileSync(binary, bytes)
  const { info, identity } = await configureLocalIdentity(app, version, hash)
  for (const file of localBinaries(contents)) {
    checkBinary(file)
    sign(file)
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', file])
  }
  if (knowledge) {
    checkBinary(knowledge)
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', knowledge])
  }
  const framework = join(frameworks, 'Electron Framework.framework/Versions/A')
  for (const name of [
    'Helpers/app_shim_loader',
    'Helpers/chrome_crashpad_handler',
    'Libraries/libffmpeg.dylib',
    'Libraries/libvk_swiftshader.dylib'
  ]) {
    sign(join(framework, name))
  }
  for (const name of ['Mantle', 'ReactiveObjC', 'Squirrel', 'Electron Framework']) {
    sign(join(frameworks, `${name}.framework`))
  }
  configureHelpers(frameworks, version)
  assertInternalLinks(app)
  sign(app)
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
  uuid.assertMacExecutableUuid(binary, bundleId)
  if (knowledge) {
    verifyKnowledge(knowledge, digest)
  }
  const sealed = plist(info)
  if (
    Object.entries(identity).some(([key, value]) => sealed[key] !== value) ||
    sealed.ElectronAsarIntegrity['Resources/app.asar'].hash !== hash
  ) {
    throw new Error('Incorrect sealed Loupist identity')
  }
}

async function packageLocal(output, digest) {
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) {
    throw new Error('Local Mac packaging requires a native Mac')
  }
  if (process.argv.length > 4 || (digest !== undefined && !/^[0-9a-f]{64}$/.test(digest))) {
    throw new Error('Usage: package:mac:local /absolute/new-directory [knowledge-sha256]')
  }
  const app = reserveOutput(output)
  try {
    const local = join(root, '.cache/mac-local')
    const dist = join(root, 'node_modules/electron/dist')
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    if (readFileSync(join(dist, 'version'), 'utf8').trim() !== pkg.devDependencies.electron) {
      throw new Error('Wrong Electron version')
    }
    if (readFileSync(join(local, 'out/main/MAC_LOCAL_ONLY'), 'utf8') !== `${bundleId}\n`) {
      throw new Error('Missing Mac local build marker')
    }
    runtime.assertPackagedNativeVariantsInstalled('darwin', process.arch)
    runtime.assertProcessHostOutputBuilt()
    const layout = await mainLayout(root)
    if (!layout.unpacked.has('out/main/loupist-worker-entry.js')) {
      throw new Error('Missing Loupist storage worker')
    }
    if (!layout.unpacked.has('out/main/loupist-receipts-worker-entry.js')) {
      throw new Error('Missing integrated Loupist receipts worker')
    }
    await verifyPreloadOutput(local)
    for (const dir of ['main', 'preload', 'renderer']) {
      verifyProductionTestSeamsInTarget(join(local, 'out', dir), dir, {
        checkPreloadFold: dir === 'preload'
      })
    }
    cpSync(join(dist, 'Electron.app'), app, {
      recursive: true,
      verbatimSymlinks: true,
      force: false,
      errorOnExist: true,
      mode: constants.COPYFILE_FICLONE
    })
    assertInternalLinks(app)
    const contents = join(app, 'Contents')
    const resources = join(contents, 'Resources')
    rmSync(join(resources, 'default_app.asar'))
    rmSync(join(resources, 'electron.icns'))
    rmSync(join(contents, 'Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt'))
    const knowledge = copyKnowledge(root, resources, digest)
    copyLocalResources(root, resources)
    await finalizePackagedSessionBundles(resources, { macUpdates: true })
    const cli = mkdtempSync(join(local, 'cli-'))
    let hash
    try {
      await buildCli({ root, outDir: cli })
      hash = await writeArchive(root, resources, layout, cli, digest)
    } finally {
      rmSync(cli, { recursive: true, force: true })
    }
    skills.collectRuntimeClosure(join(resources, 'app.asar.unpacked/out'), resources)
    buildLocalHelpers(root, contents)
    await seal(app, pkg.version, hash, knowledge, digest)
    if (!knowledge) {
      console.warn(
        'Native Knowledge omitted. World and Lens are unavailable in this build. Supply the knowledge SHA-256 to package:mac:local to include the add-on.'
      )
    }
    console.log(
      JSON.stringify({
        app,
        version: pkg.version,
        arch,
        asarHeaderSha256: hash,
        nativeKnowledge: knowledge ? 'verified' : 'omitted',
        knowledgeSha256: digest ?? null
      })
    )
  } catch (error) {
    rmSync(app, { recursive: true, force: true })
    rmdirSync(output)
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await packageLocal(process.argv[2], process.argv[3])
}
