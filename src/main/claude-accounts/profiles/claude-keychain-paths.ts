import { lstat, readFile, realpath } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { isDefinitiveAbsence } from '../../../shared/errors/definitive-filesystem-absence'
import { parseJsonWithoutByteOrderMark } from '../../../shared/text/byte-order-mark'
import { isPlainRecord } from '../../../shared/validation/plain-record'
import {
  assertDistinctClaudeProfile,
  claudeProfileMarkerPath,
  defaultClaudeHomes,
  describeClaudeProfile,
  isClaudeReauthDirectory
} from './claude-profile-paths'

/** Derive aliases from the trusted root only. A substituted leaf must never nominate another login. */
export async function ownedClaudeConfigDirs(
  dataRoot: string,
  configDir: string,
  userHome: string,
  userConfigDir?: string
): Promise<string[]> {
  const accountId = basename(dirname(configDir))
  const profile = describeClaudeProfile(dataRoot, accountId, {
    executionHostId: 'local',
    runtime: 'host'
  })
  const leaf = basename(configDir)
  if (
    (leaf !== 'home' && !isClaudeReauthDirectory(leaf)) ||
    configDir !== join(dirname(profile.home), leaf)
  ) {
    throw new Error('Invalid Claude credential directory')
  }
  const parent = dirname(profile.home)
  for (const dir of [dirname(parent), parent, configDir]) {
    if (!(await lstat(dir)).isDirectory()) {
      throw new Error('Invalid Claude credential directory')
    }
  }
  const marker = claudeProfileMarkerPath(profile)
  if (!(await lstat(marker)).isFile()) {
    throw new Error('Invalid Claude profile marker')
  }
  const record: unknown = parseJsonWithoutByteOrderMark(await readFile(marker, 'utf8'))
  if (
    !isPlainRecord(record) ||
    record.version !== profile.version ||
    record.accountId !== accountId ||
    record.runtime !== profile.target.runtime ||
    record.distro !== undefined
  ) {
    throw new Error('Unverified Claude credential directory')
  }
  const canonical = join(await realpath(dataRoot), relative(dataRoot, configDir))
  if ((await realpath(configDir)) !== canonical) {
    throw new Error('Unexpected Claude credential directory alias')
  }
  for (const home of defaultClaudeHomes(userHome, userConfigDir)) {
    assertDistinctClaudeProfile(canonical, await canonicalHome(resolve(home)))
  }
  return canonical === configDir ? [configDir] : [configDir, canonical]
}

async function canonicalHome(file: string): Promise<string> {
  try {
    return await realpath(file)
  } catch (error) {
    if (!isDefinitiveAbsence(error) || dirname(file) === file) {
      throw error
    }
    return join(await canonicalHome(dirname(file)), basename(file))
  }
}
