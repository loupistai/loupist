import { runProcess } from '@orca/process-host'
export async function closeExistingPermissionHelpers(helperAppPath: string): Promise<void> {
  // Preserve concurrent status probes when replacing permission-setup helpers.
  const executable = helperAppPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = `^${executable}/Contents/MacOS/loupist-computer-use-macos[[:space:]]+--permissions?([[:space:]]|$)`
  // Only actual completion permits a later launch; a timeout can settle before child exit.
  await runProcess({
    program: '/usr/bin/pkill',
    args: ['-f', pattern],
    timeoutMs: null,
    stdio: 'ignore'
  }).catch(() => undefined)
}
