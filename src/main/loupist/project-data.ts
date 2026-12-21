import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import {
  isPathInsideOrEqual,
  normalizeRuntimePathForLocalPlatform
} from '../../shared/file-access/cross-platform-path'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { key, requireThat } from './contract'
import { chartScope, watchlistScope } from './investment-storage'
import type { Generation } from './lens-wiki/source'
import { profileStorage } from './storage/client'

export function localPath(path: string) {
  return normalizeRuntimePathForLocalPlatform(resolve(path), process.platform)
}

export async function localDirectory(path: string) {
  requireThat(isAbsolute(path), 'unsupported_host')
  // A read must not mount a share or start a WSL distribution.
  if (process.platform === 'win32' && /^[\\/]{2}/.test(path)) {
    return localPath(path)
  }
  return localPath(await realpath(path))
}

export function outsideBotHomes(bots: string, root: string, cwd: string) {
  return !isPathInsideOrEqual(bots, root) && !isPathInsideOrEqual(bots, cwd)
}

export function projectAddress(installation: string, profile: Generation, root: string) {
  requireThat(installation && profile.id && Number.isSafeInteger(profile.createdAt), 'denied')
  return key('local.project', installation, profile.id, profile.createdAt, root)
}

export function workspaceAddress(project: string, cwd: string) {
  return key('local.workspace', project, cwd)
}

// Some physical keys are part of immutable journal receipts, Lens proofs and script hashes.
export const locations = lazyZodSchema(() => {
  const digest = z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
  return z.strictObject({
    projectId: z.string().min(1).optional(),
    lens: digest,
    imports: digest,
    chart: digest,
    legacyChart: digest
  })
})
export type Locations = z.infer<typeof locations>

export async function projectData(
  directory: string,
  installation: string,
  profile: Generation,
  binding: {
    root: string
    directory: string
    current: () => boolean
    isolated?: { owner: Generation; workspace: string; instance?: string }
  }
) {
  if (binding.isolated) {
    requireThat(binding.current(), 'denied')
    const { owner, workspace, instance } = binding.isolated
    const project = watchlistScope(installation, profile, 'project', owner)
    return {
      projectId: owner.id.startsWith('[') ? key('workspace.project', project) : owner.id,
      lens: project,
      imports: project,
      watch: project,
      chatDefaults: workspace,
      programs: key('workspace', project, workspace, instance, binding.directory),
      chart: chartScope(project, workspace, instance, binding.directory),
      legacyChart: undefined
    }
  }
  const root = await localDirectory(binding.root)
  const cwd = binding.directory === binding.root ? root : await localDirectory(binding.directory)
  const bots = resolve(directory, '..', '..', 'bots')
  requireThat(outsideBotHomes(bots, binding.root, binding.directory), 'denied')
  requireThat(outsideBotHomes(await realpath(bots).catch(() => bots), root, cwd), 'denied')
  const project = projectAddress(installation, profile, root)
  const workspace = workspaceAddress(project, cwd)
  const storage = profileStorage(directory)
  async function read(scope: string): Promise<Locations> {
    const { body } = await storage.read({ family: 'project_data', scope }, binding.current)
    return body ? locations.parse(JSON.parse(body.toString())) : {}
  }
  const [owner, checkout] = await Promise.all([read(project), read(workspace)])
  requireThat(binding.current(), 'denied')
  return {
    projectId: owner.projectId ?? project,
    lens: owner.lens ?? project,
    imports: owner.imports ?? project,
    watch: project,
    chatDefaults: workspace,
    programs: workspace,
    chart: checkout.chart ?? key('local.chart', workspace),
    legacyChart: checkout.legacyChart
  }
}
