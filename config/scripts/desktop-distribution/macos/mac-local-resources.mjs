import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative, sep } from 'node:path'
import { knowledgeAddonPath } from '../../../../src/shared/loupist/knowledge-addon-path.ts'
import runtime from '../../../packaged-runtime-node-modules.cjs'
import plugins from '../runtime-verification/verify-packaged-plugin-resources.cjs'
import { buildWorktreeCowClone } from '../../native-build/build-worktree-cow-clone.mjs'
import { buildDevMenuBarApp } from '../../native-build/macos/build-menu-bar-macos.mjs'
import {
  buildProcessQueryMacos,
  PROCESS_QUERY_EXECUTABLE
} from '../../native-build/macos/build-process-query-macos.mjs'
import issuerIndex from '../../desktop-build/issuer-index.cjs'
import { bundleId } from './mac-local-archive.mjs'

const target = `darwin-${process.arch}`
const speech = createRequire(import.meta.url)(
  '../../../../src/shared/speech/native-recognizer/transcribe-cpp-packages.json'
)[target]
const swiftHelpers = ['keyboard-layout', 'process-footprint', 'socket-owner', 'notification-status']

function copyResource(source, destination, include = () => true) {
  cpSync(source, destination, {
    recursive: true,
    force: false,
    errorOnExist: true,
    mode: constants.COPYFILE_FICLONE,
    filter(path) {
      if (
        path !== source &&
        (!include(relative(source, path)) || basename(path) === 'node_modules')
      ) {
        return false
      }
      if (/^(?:\.env(?:\..*)?|.*\.(?:sqlite3?|db)(?:-.+)?)$/i.test(basename(path))) {
        throw new Error(`Unexpected private resource: ${path}`)
      }
      const stat = lstatSync(path)
      if (!stat.isDirectory() && !stat.isFile()) {
        throw new Error(`Unexpected resource link or device: ${path}`)
      }
      return true
    }
  })
}

export function verifyKnowledge(path, digest) {
  const file = lstatSync(path)
  if (
    !file.isFile() ||
    file.nlink !== 1 ||
    realpathSync(path) !== path ||
    file.mode & 0o022 ||
    createHash('sha256').update(readFileSync(path)).digest('hex') !== digest
  ) {
    throw new Error(`Expected a protected, pinned knowledge addon: ${path}`)
  }
}

export function copyKnowledge(root, resources, digest) {
  const input = join(root, knowledgeAddonPath('darwin', process.arch))
  if (digest === undefined && !existsSync(input)) {
    return
  }
  verifyKnowledge(input, digest)
  const output = join(resources, 'loupist/knowledge.node')
  mkdirSync(dirname(output), { mode: 0o700 })
  copyFileSync(input, output, constants.COPYFILE_EXCL)
  chmodSync(output, 0o400)
  verifyKnowledge(output, digest)
  return output
}

function copyRuntime(resources) {
  const packages = runtime.createPackagedRuntimeNodeModuleResources('darwin')
  const binding = runtime.readPackage('transcribe-cpp')
  const koffi = runtime.readPackage('koffi', binding.packageDir)
  for (const { packageDir, name } of [
    binding,
    koffi,
    runtime.readPackage(`@koromix/koffi-${target}`, koffi.packageDir),
    runtime.readPackage(speech, binding.packageDir)
  ]) {
    packages.push({ from: packageDir, to: join('node_modules', name) })
  }
  for (const { from, to } of packages) {
    const name = relative('node_modules', to)
    if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) {
      throw new Error(`Invalid runtime package destination: ${to}`)
    }
    if (name.startsWith('@parcel/watcher-') && name !== `@parcel/watcher-${target}`) {
      continue
    }
    copyResource(from, join(resources, to), (path) => {
      if (name === '@orca/process-host') {
        return path === 'package.json' || path === 'dist' || path.startsWith('dist/')
      }
      if (
        name === 'node-pty' &&
        /^(prebuilds|bin|deps|third_party|src|build\/orca-.*\.(staging|unusable)-.*)$/.test(path)
      ) {
        return false
      }
      if (name === 'ssh2' && (path === 'util' || path === 'lib/protocol/crypto/build')) {
        return false
      }
      return !path.startsWith('.')
    })
  }
  runtime.prunePackagedRuntimeNodeModules(resources, 'darwin', process.arch)
  const modules = join(resources, 'node_modules')
  const entry = JSON.parse(readFileSync(join(modules, 'transcribe-cpp/package.json'), 'utf8'))
    .exports['.'].import
  if (entry !== './dist/index.js' || !lstatSync(join(modules, 'transcribe-cpp', entry)).isFile()) {
    throw new Error('Missing transcribe-cpp ESM entry')
  }
  const load = createRequire(join(resources, 'app.asar.unpacked/out/main/index.js'))
  for (const specifier of [
    ...runtime.PACKAGED_RUNTIME_PACKAGE_ROOTS,
    'serve-sim/middleware',
    'koffi'
  ]) {
    if (!load.resolve(specifier).startsWith(modules + sep)) {
      throw new Error(`Runtime dependency outside bundle: ${specifier}`)
    }
  }
}

export function copyLocalResources(root, resources) {
  const catalog = join(resources, 'loupist')
  mkdirSync(catalog, { recursive: true })
  issuerIndex.stageIssuerIndex(catalog)
  issuerIndex.verifyIssuerResource(resources)
  copyRuntime(resources)
  for (const dir of [
    'skills',
    'onboarding/feature-wall',
    'plugins/launch',
    'plugins/types',
    'plugins/declarative',
    'native-chat-visuals'
  ]) {
    copyResource(join(root, 'resources', dir), join(resources, dir))
  }
  for (const [source, destination] of [
    ['node_modules/agent-browser/skills/agent-browser', 'skills/agent-browser'],
    ['node_modules/agent-browser/skill-data', 'skill-data'],
    [`node_modules/@agent-browser/cli-${target}/bin/agent-browser`, `agent-browser-${target}`],
    [`node_modules/@vscode/ripgrep-universal/bin/${target}/rg`, `ripgrep/${target}/rg`],
    ['resources/licenses/ripgrep', 'ripgrep/licenses'],
    [
      'src/shared/text/emojibase-en-shortcodes.json',
      'node_modules/emojibase-data/en/shortcodes/emojibase.json'
    ],
    ['node_modules/electron/dist/LICENSE', 'LICENSE.electron.txt'],
    ['node_modules/electron/dist/LICENSES.chromium.html', 'LICENSES.chromium.html'],
    ['resources/build/icon.icns', 'Loupist.icns']
  ]) {
    copyResource(join(root, source), join(resources, destination))
  }
  for (const path of [
    'skills/current-manifest.json',
    'skills/released-digests.json',
    'skills/agent-browser/SKILL.md',
    'skill-data/core/SKILL.md',
    'native-chat-visuals/.claude-plugin/plugin.json',
    'Loupist.icns'
  ]) {
    const file = lstatSync(join(resources, path))
    if (!file.isFile() || !file.size) {
      throw new Error(`Invalid packaged resource: ${path}`)
    }
  }
  plugins.verifyPackagedPluginResources(resources)
  plugins.verifyPackagedPluginTypings(resources)
}

export function buildLocalHelpers(root, contents) {
  const mac = join(contents, 'MacOS')
  const resources = join(contents, 'Resources')
  execFileSync(
    process.execPath,
    [join(root, 'config/scripts/native-build/macos/build-computer-macos.mjs'), '--local'],
    {
      env: {
        ...process.env,
        ORCA_COMPUTER_MACOS_BUNDLE_ID: `${bundleId}.computer-use`,
        ORCA_COMPUTER_MACOS_SIGN_IDENTITY: '-'
      },
      stdio: 'inherit'
    }
  )
  const helperName = 'Loupist Computer Use.app'
  copyResource(
    join(root, '.cache/mac-local/computer-use/release', helperName),
    join(resources, helperName)
  )
  buildDevMenuBarApp(dirname(contents), bundleId)
  for (const name of [helperName, 'Loupist Menu Bar.app']) {
    const app = join(resources, name)
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', app])
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', app])
  }
  for (const name of swiftHelpers) {
    execFileSync(
      process.execPath,
      [
        join(root, `config/scripts/native-build/macos/build-${name}-macos.mjs`),
        '--single-arch',
        '--output',
        join(mac, `orca-${name}`),
        ...(name === 'notification-status' ? ['--bundle-id', bundleId] : [])
      ],
      { stdio: 'inherit' }
    )
  }
  const compile = (source, output, flags = []) =>
    execFileSync(
      '/usr/bin/clang',
      [
        '-mmacosx-version-min=13.4',
        '-O2',
        '-fstack-protector-strong',
        ...flags,
        join(root, 'native', source),
        '-o',
        output
      ],
      { stdio: 'inherit' }
    )
  mkdirSync(join(resources, 'bin'))
  copyResource(join(root, 'resources/darwin/bin/loupist-local'), join(resources, 'bin/loupist'))
  chmodSync(join(resources, 'bin/loupist'), 0o755)
  copyResource(
    join(root, 'resources/darwin/mac-local-cli.cjs'),
    join(resources, 'mac-local-cli.cjs')
  )
  compile('journal-file-lock/main.c', join(resources, 'bin/journal-file-lock'))
  buildWorktreeCowClone(join(resources, 'bin/orca-worktree-cow-clone'), process.arch)
  copyResource(buildProcessQueryMacos({ root, target }), join(mac, PROCESS_QUERY_EXECUTABLE))
  compile('provider-exec/provider-exec.c', join(mac, 'orca-provider-exec'), ['-std=c11'])
  const headers = join(dirname(process.execPath), '../include/node')
  for (const [source, name] of [
    ['macos-menu-dead-key/menu-dead-key.m', 'orca_menu_dead_key'],
    ['macos-history-swipe/history-swipe-lift.m', 'orca_history_swipe']
  ]) {
    compile(source, join(resources, `${name}.node`), [
      '-bundle',
      '-undefined',
      'dynamic_lookup',
      '-fobjc-arc',
      '-framework',
      'AppKit',
      `-DNODE_GYP_MODULE_NAME=${name}`,
      '-I',
      headers
    ])
  }
}

export function localBinaries(contents) {
  const resources = join(contents, 'Resources')
  const modules = join(resources, 'node_modules')
  const sim = join(modules, 'serve-sim/dist')
  return [
    ...[...swiftHelpers, 'provider-exec'].map((name) => join(contents, 'MacOS', `orca-${name}`)),
    join(contents, 'MacOS', PROCESS_QUERY_EXECUTABLE),
    ...[
      'bin/journal-file-lock',
      'bin/orca-worktree-cow-clone',
      `agent-browser-${target}`,
      `ripgrep/${target}/rg`,
      'orca_menu_dead_key.node',
      'orca_history_swipe.node'
    ].map((name) => join(resources, name)),
    join(modules, 'node-pty/build/Release/pty.node'),
    join(modules, 'node-pty/build/Release/spawn-helper'),
    join(modules, `@parcel/watcher-${target}`, 'watcher.node'),
    join(modules, `@koromix/koffi-${target}`, `darwin_${process.arch}`, 'koffi.node'),
    ...[
      'transcribe',
      'ggml',
      'ggml-base',
      'ggml-cpu',
      ...(process.arch === 'arm64' ? ['ggml-metal'] : [])
    ].map((lib) => join(modules, speech, `lib${lib}.dylib`)),
    ...[
      'native/serve-sim-native.node',
      'simcam/libSimCameraInjector.dylib',
      'simcam/serve-sim-camera-helper',
      'simax/serve-sim-ax-settings',
      'simduo/serve-sim-duo-hid',
      'simduo/serve-sim-duo-render'
    ].map((name) => join(sim, name))
  ]
}
