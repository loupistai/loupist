const { lstatSync, mkdirSync, readdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const ALLOWLIST_RECORD_CHARS = 256
const ALLOWLIST_RECORD_BYTES = ALLOWLIST_RECORD_CHARS * 2
const UNSAFE_SEGMENT_RE = /[*?|\r\n]/
const DEFAULT_LEGACY_EXTRA_FILES = ['resources\\elevate.exe']
const HASHED_ASSET_DIRS = new Set([
  'resources\\app.asar.unpacked\\out\\main\\chunks',
  'resources\\app.asar.unpacked\\out\\renderer\\assets',
  'resources\\app.asar.unpacked\\out\\mobile-web\\assets'
])
const HASHED_ASSET_NAME_RE = /^(.+)-[A-Za-z0-9_-]{8}(\.[^.\\]+)$/

function assertSafeRelativeSegments(relPath) {
  if (!relPath || relPath.startsWith('\\') || relPath.endsWith('\\')) {
    throw new Error(`Unsafe Windows manifest path: ${relPath}`)
  }
  const parts = relPath.split('\\')
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || UNSAFE_SEGMENT_RE.test(part)) {
      throw new Error(`Unsafe Windows manifest segment: ${relPath}`)
    }
  }
}

function addAncestorDirs(relPath, targetDirs, legacyAllowed) {
  const parts = relPath.split('\\')
  for (let i = 1; i < parts.length; i++) {
    const dirPath = parts.slice(0, i).join('\\')
    if (targetDirs) {
      targetDirs.add(dirPath)
    }
    legacyAllowed.add(`D|${dirPath}`)
  }
}

function walkAppOutDir(rootDir, currentDir, relPrefix, files, dirs, legacyAllowed) {
  const isHashedAssetDir = HASHED_ASSET_DIRS.has(relPrefix.toLowerCase())
  const entries = readdirSync(currentDir).sort((a, b) => a.localeCompare(b, 'en'))
  for (const name of entries) {
    const relPath = relPrefix ? `${relPrefix}\\${name}` : name
    assertSafeRelativeSegments(relPath)
    const fullPath = join(currentDir, name)
    const stat = lstatSync(fullPath)
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
      throw new Error(`Refusing non-regular entry in Windows package: ${relPath}`)
    }
    if (stat.isDirectory()) {
      dirs.push(relPath)
      legacyAllowed.add(`D|${relPath}`)
      walkAppOutDir(rootDir, fullPath, relPath, files, dirs, legacyAllowed)
    } else {
      files.push(relPath)
      legacyAllowed.add(`F|${relPath}`)
      if (isHashedAssetDir) {
        const match = HASHED_ASSET_NAME_RE.exec(name)
        if (match) {
          legacyAllowed.add(`H|${relPrefix}\\${match[1]}|${match[2]}`)
        }
      }
    }
  }
}

function pathDepth(relPath) {
  return relPath.split('\\').length
}

function compareOrdinalIgnoreCase(a, b) {
  const ua = a.toUpperCase()
  const ub = b.toUpperCase()
  const len = Math.min(ua.length, ub.length)
  for (let i = 0; i < len; i++) {
    const diff = ua.charCodeAt(i) - ub.charCodeAt(i)
    if (diff !== 0) {
      return diff
    }
  }
  return ua.length - ub.length
}

function writeUtf16LeLines(filePath, lines) {
  const content = lines.length > 0 ? `${lines.join('\r\n')}\r\n` : ''
  writeFileSync(filePath, Buffer.from(content, 'utf16le'))
}

function writeFixedWidthUtf16LeAllowlist(filePath, entries) {
  const deduped = new Map()
  for (const entry of entries) {
    const upper = entry.toUpperCase()
    if (upper.length !== entry.length) {
      throw new Error(`Allowlist entry changes length under uppercase mapping: ${entry}`)
    }
    if (entry.length > ALLOWLIST_RECORD_CHARS - 2) {
      throw new Error(
        `Allowlist entry exceeds fixed record width (${ALLOWLIST_RECORD_CHARS - 2}): ${entry}`
      )
    }
    if (!deduped.has(upper)) {
      deduped.set(upper, entry)
    }
  }
  const sorted = [...deduped.values()].sort(compareOrdinalIgnoreCase)
  const records = sorted.map(
    (entry) => `${entry}\r\n${' '.repeat(ALLOWLIST_RECORD_CHARS - entry.length - 2)}`
  )
  const buffer = Buffer.from(records.join(''), 'utf16le')
  if (buffer.length !== sorted.length * ALLOWLIST_RECORD_BYTES) {
    throw new Error('Unexpected fixed-width allowlist byte length')
  }
  writeFileSync(filePath, buffer)
  return sorted
}

function writeWindowsNsisOwnedManifests(appOutDir, outDir, productFilename, options = {}) {
  const {
    includeElevateHelper = false,
    includeUninstallerIcon = false,
    legacyExtraFiles = DEFAULT_LEGACY_EXTRA_FILES
  } = options
  const uninstallName = `Uninstall ${productFilename}.exe`
  const files = []
  const dirs = []
  const legacyAllowed = new Set()
  walkAppOutDir(appOutDir, appOutDir, '', files, dirs, legacyAllowed)

  const ownedFilesSet = new Set(
    files.filter((relPath) => relPath.toLowerCase() !== uninstallName.toLowerCase())
  )
  const ownedDirsSet = new Set(dirs)

  if (includeElevateHelper) {
    assertSafeRelativeSegments('resources\\elevate.exe')
    ownedFilesSet.add('resources\\elevate.exe')
    legacyAllowed.add('F|resources\\elevate.exe')
    addAncestorDirs('resources\\elevate.exe', ownedDirsSet, legacyAllowed)
  }
  if (includeUninstallerIcon) {
    assertSafeRelativeSegments('uninstallerIcon.ico')
    ownedFilesSet.add('uninstallerIcon.ico')
    legacyAllowed.add('F|uninstallerIcon.ico')
  }
  for (const extra of legacyExtraFiles) {
    assertSafeRelativeSegments(extra)
    legacyAllowed.add(`F|${extra}`)
    addAncestorDirs(extra, null, legacyAllowed)
  }

  const ownedFiles = [...ownedFilesSet].sort((a, b) => a.localeCompare(b, 'en'))
  const ownedDirs = [...ownedDirsSet].sort((a, b) => {
    const depthDiff = pathDepth(b) - pathDepth(a)
    return depthDiff !== 0 ? depthDiff : a.localeCompare(b, 'en')
  })

  legacyAllowed.add(`F|${uninstallName}`)

  mkdirSync(outDir, { recursive: true })
  const ownedFilesPath = join(outDir, 'loupist-owned-files.txt')
  const ownedDirsPath = join(outDir, 'loupist-owned-dirs.txt')
  const legacyAllowlistPath = join(outDir, 'loupist-legacy-allowlist.txt')

  writeUtf16LeLines(ownedFilesPath, ownedFiles)
  writeUtf16LeLines(ownedDirsPath, ownedDirs)
  const legacyEntries = writeFixedWidthUtf16LeAllowlist(legacyAllowlistPath, legacyAllowed)

  return {
    ownedFilesPath,
    ownedDirsPath,
    legacyAllowlistPath,
    fileCount: ownedFiles.length,
    dirCount: ownedDirs.length,
    legacyCount: legacyEntries.length
  }
}

module.exports = {
  ALLOWLIST_RECORD_CHARS,
  ALLOWLIST_RECORD_BYTES,
  writeWindowsNsisOwnedManifests
}
