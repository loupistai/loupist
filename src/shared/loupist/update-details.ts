import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function updateDetails(root: string): Promise<string[]> {
  try {
    const directory = join(root, '.loupist-upgrades')
    const path = join(directory, 'lifecycle.log')
    if (!(await lstat(directory)).isDirectory()) {
      return []
    }
    const info = await lstat(path)
    if (!info.isFile() || info.size > 16 * 1024) {
      return []
    }
    return (await readFile(path, 'utf8'))
      .split('\n')
      .filter((line) =>
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z [a-z-]{2,48}( \d{1,9})?$/.test(line)
      )
      .slice(-50)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return []
    }
    throw error
  }
}
