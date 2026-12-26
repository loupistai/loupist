import { runProcess } from '@orca/process-host'

const LEGACY_PREFIX = 'com.stablyai.orca.terminal.'
const CURRENT_PREFIX = 'ai.loupist.desktop.terminal.'

/** Pre-0.3.8 Loupist builds registered macOS launchd terminal services under the upstream prefix. */
export function retiredMacDaemonJobPrefixes(currentPrefix: string): string[] {
  if (!currentPrefix.startsWith(CURRENT_PREFIX)) {
    return [currentPrefix]
  }
  return [currentPrefix, currentPrefix.replace(CURRENT_PREFIX, LEGACY_PREFIX)]
}

/** Boot out any lingering pre-0.3.8 terminal daemon launchd jobs scoped to this profile hash. */
export async function listLegacyMacDaemonJobLabels(profileHash: string): Promise<string[]> {
  const prefix = `${LEGACY_PREFIX}${profileHash}.`
  const result = await runProcess({
    program: '/bin/launchctl',
    args: ['list'],
    timeoutMs: 3_000,
    maxOutputBytes: 128 * 1024
  })
  if (result.code !== 0 || result.timedOut || result.outputTruncated) {
    return []
  }
  const labels = new Set<string>()
  for (const line of result.stdout.split('\n')) {
    const label = line.trim().split(/\s+/)[2]
    if (label?.startsWith(prefix)) {
      labels.add(label)
    }
  }
  return [...labels]
}
