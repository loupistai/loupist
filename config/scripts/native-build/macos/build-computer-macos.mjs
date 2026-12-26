import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import mac from '../../../loupist-mac.cjs'
import { MACOS_DEPLOYMENT_TARGET } from '../posix/build-provider-exec.mjs'

const repoRoot = path.resolve(import.meta.dirname, '../../../..')
const packagePath = path.join(repoRoot, 'native', 'computer-use-macos')
const buildPath = process.argv.includes('--local')
  ? path.join(repoRoot, '.cache/mac-local/computer-use')
  : path.join(packagePath, '.build')
const binaryPath = path.join(buildPath, 'release', 'orca-computer-use-macos')
const appPath = path.join(buildPath, 'release', 'Loupist Computer Use.app')
const appExecutablePath = path.join(appPath, 'Contents', 'MacOS', 'loupist-computer-use-macos')
const appIconPath = path.join(appPath, 'Contents', 'Resources', 'AppIcon.icns')
const bundleId = process.env.ORCA_COMPUTER_MACOS_BUNDLE_ID ?? 'ai.loupist.computer-use'
const displayName = 'Loupist Computer Use'
// afterPack signs the final, thinned release bundle with the configured team's identity.
const signingIdentity = mac.signing().isMacRelease
  ? '-'
  : (process.env.ORCA_COMPUTER_MACOS_SIGN_IDENTITY ?? '-')
const universalTriples = ['arm64-apple-macosx', 'x86_64-apple-macosx']

if (process.platform !== 'darwin') {
  process.exit(0)
}

assertPackageMatchesDeploymentTarget()
buildUniversalBinary()
chmodSync(binaryPath, 0o755)
createHelperApp()

// Why: the binary's minos comes from Package.swift and the plist floor from
// MACOS_DEPLOYMENT_TARGET; if they drift, Launch Services rejects the helper (#20418).
function assertPackageMatchesDeploymentTarget() {
  const manifest = readFileSync(path.join(packagePath, 'Package.swift'), 'utf8')
  const packageTarget = manifest.match(/\.macOS\("([^"]+)"\)/)?.[1]
  if (packageTarget !== MACOS_DEPLOYMENT_TARGET) {
    console.error(
      `Package.swift platform .macOS(${packageTarget ?? '<unparsed>'}) must equal MACOS_DEPLOYMENT_TARGET (${MACOS_DEPLOYMENT_TARGET}).`
    )
    process.exit(1)
  }
}

function buildUniversalBinary() {
  const builtBinaries = universalTriples.map((triple) => {
    // SwiftPM 6.4+ swiftbuild default skips the .build/<triple>/release layout lipo reads (#21145)
    run('swift', [
      'build',
      '-c',
      'release',
      '--package-path',
      packagePath,
      '--scratch-path',
      buildPath,
      '--triple',
      triple,
      '--build-system',
      'native'
    ])
    return path.join(buildPath, triple, 'release', 'orca-computer-use-macos')
  })
  // Replace SwiftPM's .build/release symlink with a real directory so CI caches archive the universal outputs.
  rmSync(path.dirname(binaryPath), { recursive: true, force: true })
  mkdirSync(path.dirname(binaryPath), { recursive: true })
  run('lipo', ['-create', ...builtBinaries, '-output', binaryPath])
  run('strip', ['-x', binaryPath])
}

function createHelperApp() {
  rmSync(appPath, { recursive: true, force: true })
  mkdirSync(path.dirname(appExecutablePath), { recursive: true })
  mkdirSync(path.join(appPath, 'Contents', 'Resources'), { recursive: true })
  copyFileSync(binaryPath, appExecutablePath)
  copyFileSync(path.join(repoRoot, 'resources', 'build', 'icon.icns'), appIconPath)
  chmodSync(appExecutablePath, 0o755)
  writeFileSync(path.join(appPath, 'Contents', 'Info.plist'), infoPlist(), 'utf8')
  run('codesign', ['--force', '--deep', '--sign', signingIdentity, appPath])
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.signal) {
    process.kill(process.pid, result.signal)
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

function infoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>loupist-computer-use-macos</string>
  <key>CFBundleIdentifier</key>
  <string>${escapePlist(bundleId)}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleName</key>
  <string>${escapePlist(displayName)}</string>
  <key>CFBundleDisplayName</key>
  <string>${escapePlist(displayName)}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>${MACOS_DEPLOYMENT_TARGET}</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAccessibilityUsageDescription</key>
  <string>Loupist Computer Use needs Accessibility permission to read and interact with app interfaces when you ask Loupist to use apps.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>Loupist Computer Use needs Screen Recording permission to capture app windows when you ask Loupist to inspect your screen.</string>
</dict>
</plist>
`
}

function escapePlist(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}
