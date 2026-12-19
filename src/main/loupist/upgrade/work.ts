import { join } from 'node:path'
import { verify } from '../../../shared/loupist/upgrade/compatibility'
import { entry, list, type ProfilePlan } from '../../../shared/loupist/upgrade/inventory'
import { tree } from './plan'
import { checkedPath, pathFor, secureDirectory } from './snapshot'

// Keep adapter paths short without changing persisted profile IDs, scope keys or journal names.
export function workingTree(root: string, profiles: ProfilePlan[]) {
  const ids = profiles.map((p) => p.id)
  const scopes = new Map<string, string>()
  const aliases: string[] = []

  function scopeName(scope: string) {
    let alias = scopes.get(scope)
    if (!alias) {
      alias = String(aliases.push(scope) - 1)
      scopes.set(scope, alias)
    }
    return alias
  }

  function profileDir(id: string) {
    const index = ids.indexOf(id)
    verify(index !== -1)
    return checkedPath(root, `p/${index}`)
  }

  function path(key: string) {
    const match = /^profiles\/([^/]+)\/(.+)$/.exec(key)
    if (!match) {
      return pathFor(root, key)
    }
    const rest = match[2].replace(
      /^(aie|loupist)\/lens\/([^/]+)\//,
      (_, dir: string, scope: string) => `${dir}/lens/${scopeName(scope)}/`
    )
    return checkedPath(profileDir(match[1]), rest)
  }

  function collect(files: Set<string>) {
    const staged = new Set<string>()
    tree(root, 'p', staged)
    for (const key of staged) {
      const [, index, ...parts] = key.split('/')
      const id = ids[Number(index)]
      verify(id)
      if (
        (parts[0] === 'loupist' || parts[0] === 'aie') &&
        parts[1] === 'lens' &&
        parts.length > 3
      ) {
        const scope = aliases[Number(parts[2])]
        verify(scope)
        parts[2] = scope
      }
      const original = `profiles/${id}/${parts.join('/')}`
      verify(path(original) === join(root, key))
      files.add(original)
    }
  }

  return { root, profileDir, path, collect }
}

export async function protectDatabaseParents(dir: string) {
  if (process.platform !== 'win32') {
    return
  }
  const data = join(dir, 'loupist')
  const parents = [dir]
  if (entry(data, true)) {
    parents.push(data)
    for (const name of list(data)) {
      if (/^world-[a-f0-9]{64}$/.test(name)) {
        parents.push(join(data, name))
      }
    }
  }
  for (const parent of parents) {
    verify(entry(parent, true))
    await secureDirectory(parent)
  }
}
