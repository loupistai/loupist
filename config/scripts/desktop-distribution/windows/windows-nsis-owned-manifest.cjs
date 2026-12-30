const { lstatSync, mkdirSync, readdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const UNSAFE_SEGMENT_RE = /[*?\r\n]/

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

function walkAppOutDir(rootDir, currentDir, relPrefix, files, dirs, legacyAllowed) {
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
      if (
        relPrefix === '' ||
        relPrefix === 'locales' ||
        relPrefix === 'resources' ||
        relPrefix === 'resources\\bin' ||
        relPrefix === 'resources\\loupist'
      ) {
        legacyAllowed.add(`D|${relPath}`)
      }
      walkAppOutDir(rootDir, fullPath, relPath, files, dirs, legacyAllowed)
    } else {
      files.push(relPath)
      if (
        relPrefix === '' ||
        relPrefix === 'locales' ||
        relPrefix === 'resources' ||
        relPrefix === 'resources\\bin' ||
        relPrefix === 'resources\\loupist'
      ) {
        legacyAllowed.add(`F|${relPath}`)
      }
    }
  }
}

function pathDepth(relPath) {
  return relPath.split('\\').length
}

function writeUtf16LeLines(filePath, lines) {
  const content = lines.length > 0 ? `${lines.join('\r\n')}\r\n` : ''
  writeFileSync(filePath, Buffer.from(content, 'utf16le'))
}

function writeWindowsNsisOwnedManifests(appOutDir, outDir, productFilename) {
  const uninstallName = `Uninstall ${productFilename}.exe`
  const files = []
  const dirs = []
  const legacyAllowed = new Set()
  walkAppOutDir(appOutDir, appOutDir, '', files, dirs, legacyAllowed)

  const ownedFilesSet = new Set(
    files.filter((relPath) => relPath.toLowerCase() !== uninstallName.toLowerCase())
  )
  ownedFilesSet.add('uninstallerIcon.ico')
  const ownedFiles = [...ownedFilesSet].sort((a, b) => a.localeCompare(b, 'en'))

  const ownedDirs = [...new Set(dirs)].sort((a, b) => {
    const depthDiff = pathDepth(b) - pathDepth(a)
    return depthDiff !== 0 ? depthDiff : a.localeCompare(b, 'en')
  })

  legacyAllowed.add(`F|${uninstallName}`)
  legacyAllowed.add('F|uninstallerIcon.ico')
  const legacyEntries = [...legacyAllowed].sort((a, b) => a.localeCompare(b, 'en'))

  mkdirSync(outDir, { recursive: true })
  const ownedFilesPath = join(outDir, 'loupist-owned-files.txt')
  const ownedDirsPath = join(outDir, 'loupist-owned-dirs.txt')
  const legacyAllowlistPath = join(outDir, 'loupist-legacy-allowlist.txt')

  writeUtf16LeLines(ownedFilesPath, ownedFiles)
  writeUtf16LeLines(ownedDirsPath, ownedDirs)
  writeUtf16LeLines(legacyAllowlistPath, legacyEntries)

  return {
    ownedFilesPath,
    ownedDirsPath,
    legacyAllowlistPath,
    fileCount: ownedFiles.length,
    dirCount: ownedDirs.length
  }
}

module.exports = { writeWindowsNsisOwnedManifests }
