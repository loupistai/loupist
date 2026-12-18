import { join } from 'node:path'

export function profileFolder(directory: string, name: 'loupist' | 'loupist-asset-cache') {
  return join(directory, name)
}
