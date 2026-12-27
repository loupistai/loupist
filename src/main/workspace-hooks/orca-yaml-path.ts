import { workspaceConfig } from '../loupist/config'
import { windowsFsPath } from '../wsl/filesystem/wsl-unc-drive-fs-path'

export function orcaYamlPath(repoPath: string) {
  return workspaceConfig(windowsFsPath(repoPath))
}
