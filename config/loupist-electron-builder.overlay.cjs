const { execFileSync } = require('node:child_process')
const { chmodSync, existsSync, lstatSync, readdirSync, readFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const {
  CLI_KNOWLEDGE_DATA,
  normalizeElectronArchitecture
} = require('./packaged-runtime-node-modules.cjs')
const {
  stampDistribution,
  taggedDistribution
} = require('./scripts/desktop-distribution/loupist-distribution.cjs')
const { isWindowsArm64Build } = require('./windows-package-architecture.cjs')
const {
  resource: issuerResource,
  verifyIssuerResource
} = require('./scripts/desktop-build/issuer-index.cjs')
const { buildKnowledge, knowledgeDigest } = require('./scripts/native-build/build-knowledge.cjs')
const {
  buildElectronBuilderExtraMetadata
} = require('./scripts/desktop-distribution/windows/windows-pe-short-version.cjs')
const { windowsDesktopLauncher } = require('./windows-desktop-launcher.cjs')

const product = require('../src/shared/app-lifecycle/identity/loupist-product.json')
const { files: windowsLauncherFiles } = windowsDesktopLauncher(product)

function findInstalledMacSigningIdentity(keychainFile, macTeamId) {
  try {
    const output = execFileSync(
      'security',
      ['find-identity', '-v', '-p', 'codesigning', ...(keychainFile ? [keychainFile] : [])],
      { encoding: 'utf8' }
    )
    return (
      [...output.matchAll(/"([^"]*Developer ID Application:[^"]+)"/g)]
        .map((match) => match[1])
        .find((name) => name.endsWith(`(${macTeamId})`)) ?? null
    )
  } catch {}
  return null
}

async function signMacHelper(helperPath, helperName, packager, options) {
  const { isMacRelease, macTeamId, entitlements } = options
  if (!existsSync(helperPath)) {
    if (isMacRelease) {
      throw new Error(`Missing ${helperName} helper at ${helperPath}`)
    }
    return
  }
  const codeSigningInfo =
    isMacRelease && process.env.CSC_LINK && packager?.codeSigningInfo?.value
      ? await packager.codeSigningInfo.value
      : null
  const identity = isMacRelease
    ? findInstalledMacSigningIdentity(codeSigningInfo?.keychainFile, macTeamId)
    : '-'
  if (!identity) {
    throw new Error(`Missing signing identity for ${helperName} helper`)
  }
  const args = ['--force', '--sign', identity]
  if (isMacRelease) {
    args.push('--options', 'runtime', '--timestamp')
  }
  if (entitlements) {
    args.push('--entitlements', entitlements)
  }
  args.push(helperPath)
  execFileSync('codesign', args, { stdio: 'inherit' })
  execFileSync('codesign', ['--verify', '--strict', helperPath], { stdio: 'inherit' })
}

// Missing extraResources can be warnings, and a reused output directory can retain another CLI.
function assertWindowsLauncherLayout(appDir, productFilename) {
  const resources = join(appDir, 'resources')
  const bin = join(resources, 'bin')
  for (const dir of [appDir, resources, bin]) {
    if (!lstatSync(dir).isDirectory()) {
      throw new Error(`Expected a Windows package directory: ${dir}`)
    }
  }
  if (
    productFilename !== product.nativeName ||
    !lstatSync(join(appDir, `${product.nativeName}.exe`)).isFile()
  ) {
    throw new Error('Unexpected Windows desktop executable')
  }
  for (const { to } of windowsLauncherFiles) {
    const filePath = join(resources, to)
    if (!lstatSync(filePath).isFile()) {
      throw new Error(`Expected a regular Windows launcher: ${filePath}`)
    }
  }
  for (const dir of [appDir, bin]) {
    if (readdirSync(dir).some((name) => /^orca\.(exe|cmd)$/i.test(name))) {
      throw new Error(`Unexpected legacy executable in Windows package: ${dir}`)
    }
  }
}

function replaceResource(resources, matcher, replacement) {
  return resources.flatMap((entry) => {
    if (entry && typeof entry === 'object' && matcher(entry)) {
      return replacement === null ? [] : Array.isArray(replacement) ? replacement : [replacement]
    }
    return [entry]
  })
}

function replaceMacUsageStrings(extendInfo) {
  const updated = {}
  for (const [key, value] of Object.entries(extendInfo ?? {})) {
    updated[key] =
      typeof value === 'string' && value.startsWith('Orca allows ')
        ? value.replace(/^Orca /, `${product.name} `)
        : value
  }
  return { ...updated, CFBundleDisplayName: product.name }
}

function ensureLoupistLauncherExecutable(resourcesDir, electronPlatformName) {
  if (electronPlatformName === 'win32') {
    return
  }
  const launcherPath = join(resourcesDir, 'bin', 'loupist')
  if (existsSync(launcherPath)) {
    chmodSync(launcherPath, 0o755)
  }
}

function applyLoupistElectronBuilderOverlay(config) {
  const macSign = process.env.LOUPIST_MAC_SIGN || 'adhoc'
  if (!['adhoc', 'developer-id'].includes(macSign)) {
    throw new Error('LOUPIST_MAC_SIGN must be adhoc or developer-id')
  }
  const isMacRelease = macSign === 'developer-id'
  const macTeamId = process.env.APPLE_TEAM_ID || 'FX2J28HNK6'
  if (isMacRelease) {
    process.env.APPLE_TEAM_ID = macTeamId
  }
  const isWinHourly = process.env.ORCA_WIN_HOURLY === '1'
  const isWinAdhoc = process.env.ORCA_WIN_ADHOC === '1'
  const isWinDevChannel = isWinHourly || isWinAdhoc
  const isLinuxHourly = process.env.ORCA_LINUX_HOURLY === '1'
  const isLinuxAdhoc = process.env.ORCA_LINUX_ADHOC === '1'
  const isLinuxDevChannel = isLinuxHourly || isLinuxAdhoc
  const isLinuxArm64Release = process.env.ORCA_LINUX_ARM64_RELEASE === '1'
  const localBuildVersion =
    isMacRelease || isWinDevChannel || isLinuxDevChannel
      ? undefined
      : process.env.ORCA_LOCAL_BUILD_VERSION
  const isHourlyChannel = isWinHourly || isLinuxHourly
  const isAdhocChannel = isWinAdhoc || isLinuxAdhoc
  const devChannelBuildVersion = isHourlyChannel
    ? process.env.ORCA_HOURLY_BUILD_VERSION
    : isAdhocChannel
      ? process.env.ORCA_ADHOC_BUILD_VERSION
      : undefined
  const rootPackageVersion = JSON.parse(
    readFileSync(join(__dirname, '..', 'package.json'), 'utf8')
  ).version
  const distribution = taggedDistribution(rootPackageVersion, process.platform, process.arch)
  const macUpdates = distribution?.channel === 'mac'
  const extraMetadata = buildElectronBuilderExtraMetadata({
    versionOverride: devChannelBuildVersion ?? localBuildVersion,
    packageVersion: rootPackageVersion
  })
  const appId = product.id
  const desktopProtocols = [{ name: product.name, schemes: [product.slug] }]
  const signingOpts = { isMacRelease, macTeamId }

  const patchResources = (list, platform) => {
    let next = [issuerResource, ...(list ?? [])]
    if (platform === 'darwin') {
      next = [
        ...next.slice(0, 1),
        ...(macUpdates
          ? [
              {
                from: 'config/scripts/desktop-distribution/macos/app-update.yml',
                to: 'app-update.yml'
              }
            ]
          : []),
        ...next.slice(1)
      ]
      next = replaceResource(
        next,
        (e) => e.from === 'resources/darwin/bin/orca' && e.to === 'bin/orca',
        { from: 'resources/darwin/bin/orca', to: 'bin/loupist' }
      )
      next = replaceResource(next, (e) => e.to === 'Orca Computer Use.app', {
        from: 'native/computer-use-macos/.build/release/Loupist Computer Use.app',
        to: 'Loupist Computer Use.app'
      })
      next = replaceResource(next, (e) => e.to === 'Orca Menu Bar.app', {
        from: 'native/menu-bar-macos/.build/release/Loupist Menu Bar.app',
        to: 'Loupist Menu Bar.app'
      })
      const insertIdx = next.findIndex(
        (e) => typeof e?.from === 'string' && e.from.includes('runtime-node-modules')
      )
      const knowledgeEntry = {
        from: '.cache/knowledge/darwin-${arch}/knowledge.node',
        to: 'loupist/knowledge.node'
      }
      if (insertIdx === -1) {
        next.push(knowledgeEntry)
      } else {
        next.splice(insertIdx, 0, knowledgeEntry)
      }
    } else if (platform === 'win32') {
      next = replaceResource(next, (e) => e.to === 'bin/orca.cmd', null)
      next = replaceResource(next, (e) => e.to === 'bin/orca.exe', windowsLauncherFiles)
      const insertIdx = next.findIndex(
        (e) => typeof e?.from === 'string' && e.from.includes('windows-runtime')
      )
      const knowledgeEntry = {
        from: '.cache/knowledge/win32-${arch}/knowledge.node',
        to: 'loupist/knowledge.node'
      }
      if (insertIdx === -1) {
        next.push(knowledgeEntry)
      } else {
        next.splice(insertIdx, 0, knowledgeEntry)
      }
    } else if (platform === 'linux') {
      next = replaceResource(
        next,
        (e) => e.from === 'resources/linux/bin/orca-ide' && e.to === 'bin/orca-ide',
        { from: 'resources/linux/bin/orca-ide', to: 'bin/loupist' }
      )
    }
    return next
  }

  const nextFiles = (config.files ?? []).flatMap((entry) => {
    if (entry === '!native{,/**/*}') {
      return [entry, '!crates{,/**/*}', CLI_KNOWLEDGE_DATA, '!resources/build{,/**/*}']
    }
    return [entry]
  })

  const nextAsarUnpack = (config.asarUnpack ?? []).flatMap((entry) => {
    if (entry === 'out/shared/**') {
      return [entry, `${CLI_KNOWLEDGE_DATA.to}/*.json`]
    }
    if (entry === 'out/main/bots-db-worker-entry.js') {
      return [
        entry,
        'out/main/loupist-receipts-worker-entry.js',
        'out/main/asset-cache-worker-entry.js',
        'out/main/loupist-worker-entry.js'
      ]
    }
    return [entry]
  })

  const upstreamBeforePack = config.beforePack
  const upstreamAfterPack = config.afterPack

  const result = {
    ...config,
    appId,
    productName: product.nativeName,
    ...(Object.keys(extraMetadata).length > 0 ? { extraMetadata } : {}),
    files: nextFiles,
    asarUnpack: nextAsarUnpack,
    win: {
      executableName: product.nativeName,
      protocols: desktopProtocols,
      icon: 'resources/build/icon.ico',
      target: ['nsis'],
      extraResources: patchResources(config.win?.extraResources, 'win32')
    },
    nsis: {
      artifactName: isWindowsArm64Build()
        ? 'Loupist-Windows-arm64-setup.${ext}'
        : 'Loupist-Windows-x64-setup.${ext}',
      shortcutName: product.nativeName,
      uninstallDisplayName: product.nativeName,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      runAfterFinish: true,
      deleteAppDataOnUninstall: false,
      perMachine: false,
      allowElevation: false,
      include: resolve(__dirname, 'nsis', 'loupist-installer-hooks.nsh')
    },
    mac: {
      ...config.mac,
      appId: isMacRelease ? appId : `${appId}.local`,
      identity: isMacRelease ? macTeamId : '-',
      protocols: desktopProtocols,
      signIgnore: [
        '/Contents/Resources/loupist/knowledge[.]node$',
        ...(config.mac?.signIgnore ?? []).map((entry) =>
          entry === '/Contents/Resources/Orca Menu Bar\\.app(?:/|$)'
            ? '/Contents/Resources/Loupist Menu Bar\\.app(?:/|$)'
            : entry === '/Contents/Resources/Orca Computer Use\\.app(?:/|$)'
              ? '/Contents/Resources/Loupist Computer Use\\.app(?:/|$)'
              : entry
        )
      ],
      extendInfo: {
        ...replaceMacUsageStrings(config.mac?.extendInfo),
        ...(macUpdates ? { ElectronSquirrelPreventDowngrades: true } : {})
      },
      hardenedRuntime: isMacRelease,
      notarize: isMacRelease,
      extraResources: patchResources(config.mac?.extraResources, 'darwin'),
      target: ['dmg']
    },
    forceCodeSigning: isMacRelease,
    dmg: {
      ...config.dmg,
      artifactName: 'Loupist-macOS-${arch}.${ext}',
      sign: isMacRelease
    },
    linux: {
      ...config.linux,
      protocols: desktopProtocols,
      executableName: product.slug,
      desktop: {
        ...config.linux?.desktop,
        entry: {
          ...config.linux?.desktop?.entry,
          Name: product.name
        }
      },
      extraResources: patchResources(config.linux?.extraResources, 'linux'),
      maintainer: 'loupistai'
    },
    appImage: {
      ...config.appImage,
      artifactName: isLinuxArm64Release ? 'loupist-linux-arm64.${ext}' : 'loupist-linux.${ext}'
    },
    deb: {
      ...config.deb,
      packageName: product.slug,
      artifactName: 'loupist_${version}_${arch}.${ext}'
    },
    rpm: {
      ...config.rpm,
      packageName: product.slug,
      artifactName: 'loupist-${version}.${arch}.${ext}'
    },
    publish: null,
    beforePack: async (context, ...rest) => {
      await upstreamBeforePack(context, ...rest)
      const platform = context.electronPlatformName
      if (platform === 'darwin' || platform === 'win32') {
        if (platform === 'darwin' && isMacRelease) {
          await import('./scripts/desktop-distribution/macos/verify-macos-release-env.mjs')
        }
        const { digest } = await buildKnowledge(
          platform,
          normalizeElectronArchitecture(context.arch),
          (file) => signMacHelper(file, 'Knowledge', context.packager, signingOpts)
        )
        context.packager.config.extraMetadata.loupistKnowledgeSha256 = digest
      }
    },
    afterPack: async (context) => {
      if (context.electronPlatformName === 'win32') {
        assertWindowsLauncherLayout(context.appOutDir, context.packager.appInfo.productFilename)
      }
      await upstreamAfterPack(context)
      const resourcesDir =
        context.electronPlatformName === 'darwin'
          ? join(
              context.appOutDir,
              `${context.packager.appInfo.productFilename}.app`,
              'Contents',
              'Resources'
            )
          : join(context.appOutDir, 'resources')
      verifyIssuerResource(resourcesDir)
      if (['darwin', 'win32'].includes(context.electronPlatformName)) {
        stampDistribution(resourcesDir, distribution, context)
        const addon = join(resourcesDir, 'loupist/knowledge.node')
        const asar = require('@electron/asar')
        const manifest = JSON.parse(
          asar.extractFile(join(resourcesDir, 'app.asar'), 'package.json')
        )
        if (
          !lstatSync(addon).isFile() ||
          knowledgeDigest(addon) !== manifest.loupistKnowledgeSha256
        ) {
          throw new Error('Packaged Knowledge digest mismatch')
        }
      }
      const { finalizePackagedSessionBundles } =
        await import('./scripts/skills/bundle-generation/generate-bundled-skill-guides.mjs')
      await finalizePackagedSessionBundles(resourcesDir, { macUpdates })
      ensureLoupistLauncherExecutable(resourcesDir, context.electronPlatformName)
    }
  }
  delete result.protocols
  delete result.disableAsarIntegrity
  return result
}

module.exports = applyLoupistElectronBuilderOverlay
