import type { Stats } from 'node:fs'
import { verify } from './compatibility'

export const databases = {
  core: ['profile-state.db', 0],
  investment: ['loupist.sqlite', 0x4c505354],
  execution: ['loupist/execution-v1.sqlite', 0x41494552],
  assetCache: ['loupist-asset-cache/openfigi-v3.sqlite', 0x41494546],
  knowledge: ['loupist/knowledge-v1.sqlite', 0x41494531]
} as const
type Store = keyof typeof databases
export const stores = Object.keys(databases).filter((name): name is Store =>
  Object.hasOwn(databases, name)
)

export function checkEntry(stat: Stats, directory: boolean) {
  verify(
    (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
      (process.platform === 'win32' || stat.uid === process.getuid?.())
  )
}

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function databaseHeader(header: Buffer, bytesRead: number) {
  verify(bytesRead === 100 && header.toString('ascii', 0, 16) === 'SQLite format 3\0')
  return { version: header.readUInt32BE(60), application: header.readUInt32BE(68) }
}
