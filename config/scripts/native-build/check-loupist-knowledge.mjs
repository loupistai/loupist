import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

const manifest = resolve(import.meta.dirname, '../../../crates/loupist-knowledge/Cargo.toml')
const env = process.platform === 'darwin' ? { ...process.env, TMPDIR: '/private/tmp' } : process.env
for (const [command, ...args] of [
  ['fmt', '--check'],
  ['clippy', '--locked', '--all-targets', '--', '-D', 'warnings'],
  ['test', '--locked']
]) {
  execFileSync('cargo', [command, '--manifest-path', manifest, ...args], { stdio: 'inherit', env })
}
