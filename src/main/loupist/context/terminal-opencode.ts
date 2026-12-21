import { withOpenCodeInstructionsFile } from '../../opencode/opencode-inline-config'
import {
  openCodeSourceConfigDirectory,
  writeOpenCodeInstructionsConfigDir
} from '../../opencode/opencode-instructions-config-dir'
import { withOpenCodeStandaloneServer } from '../../opencode/opencode-private-server'
import { probeOpenCodeLaunchCapabilities } from '../../opencode/model-launch/opencode-launch-capabilities'
import { loadOpenCodeSkillRoots } from '../../acp/launch/acp-skill-roots'
import type { BundledLoupistSkillsBundle } from './bundled-skills-delivery'
import type { terminalInvocation } from './terminal-command'
import type { terminalContextFolder } from './terminal-files'
import type { TuiAgent } from '../../../shared/agent-launch/catalog/tui-agent'
import type { AgentStartupShell } from '../../../shared/agent-launch/startup/tui-agent-startup-shell'

export async function openCodeContext(
  route: 'OPENCODE_CONFIG_CONTENT' | 'KILO_CONFIG_CONTENT' | 'MIMOCODE_CONFIG_CONTENT',
  launch: { agent: TuiAgent; command: string; shell: AgentStartupShell },
  invocation: NonNullable<ReturnType<typeof terminalInvocation>>,
  env: Record<string, string>,
  text: string,
  files: Awaited<ReturnType<typeof terminalContextFolder>>,
  skills: BundledLoupistSkillsBundle | null
) {
  const { agent, shell } = launch
  const { command, tokens, cwd } = invocation
  if (
    route === 'OPENCODE_CONFIG_CONTENT' &&
    (env.ORCA_OPENCODE_PLUGIN_API === 'v2' || agent === 'opencode2')
  ) {
    const standalone = withOpenCodeStandaloneServer(command, shell)
    if (standalone === command && !tokens.includes('--standalone')) {
      return null
    }
    const source = openCodeSourceConfigDirectory(env)
    await writeOpenCodeInstructionsConfigDir(files.directory, source, text)
    const capabilities = skills
      ? await probeOpenCodeLaunchCapabilities({ command, agent, env, cwd }).catch(() => null)
      : null
    const bundle =
      skills && capabilities
        ? await loadOpenCodeSkillRoots({ roots: [skills.root], env, version: capabilities.version })
        : null
    return {
      command: invocation.replaceCommand(standalone),
      env: {
        ...bundle?.env,
        OPENCODE_CONFIG_DIR: files.directory,
        ORCA_OPENCODE_CONFIG_DIR: files.directory
      }
    }
  }
  // OpenCode 1 replaces configured skill paths with any inline list. Use CLI skill lookup there.
  const config = withOpenCodeInstructionsFile(env[route], await files.write(text))
  return config ? { command: launch.command, env: { [route]: config } } : null
}
