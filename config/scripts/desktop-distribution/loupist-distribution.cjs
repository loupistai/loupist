const { existsSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const markerName = 'loupist-distribution.json'

function releaseTag(env = process.env) {
  if (
    !/^refs\/tags\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(env.GITHUB_REF) ||
    env.GITHUB_ACTIONS !== 'true' ||
    env.GITHUB_REPOSITORY !== 'loupistai/loupist' ||
    env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
    !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) ||
    env.ORCA_LOCAL_BUILD_VERSION ||
    env.ORCA_WIN_HOURLY === '1' ||
    env.ORCA_WIN_ADHOC === '1'
  ) {
    return null
  }
  return env.GITHUB_REF.slice('refs/tags/'.length)
}

function taggedDistribution(version, platform, arch, env = process.env) {
  if (releaseTag(env) !== `v${version}`) {
    return null
  }
  const ref = env.GITHUB_REF
  const mac =
    platform === 'darwin' &&
    arch === 'arm64' &&
    env.LOUPIST_MAC_SIGN === 'developer-id' &&
    env.APPLE_TEAM_ID === 'FX2J28HNK6'
  if (!mac && !(platform === 'win32' && arch === 'x64')) {
    return null
  }
  const workflow = mac ? 'macos-release.yml' : 'windows-release.yml'
  if (env.GITHUB_WORKFLOW_REF !== `loupistai/loupist/.github/workflows/${workflow}@${ref}`) {
    return null
  }
  return { channel: mac ? 'mac' : 'nsis', version, commit: env.GITHUB_SHA }
}

function stampDistribution(resources, marker, context) {
  const mac = marker?.channel === 'mac'
  if (existsSync(join(resources, 'app-update.yml')) !== mac) {
    throw new Error('Unexpected desktop update configuration')
  }
  const file = join(resources, markerName)
  if (!marker) {
    if (existsSync(file)) {
      throw new Error('Unexpected desktop distribution marker')
    }
    return
  }
  if (
    context.electronPlatformName !== (mac ? 'darwin' : 'win32') ||
    context.arch !== (mac ? 3 : 1) ||
    context.packager.appInfo.version !== marker.version ||
    !context.targets.some((target) => target.name === (mac ? 'dmg' : 'nsis'))
  ) {
    throw new Error('Desktop release target does not match the workflow')
  }
  writeFileSync(file, `${JSON.stringify(marker)}\n`, { flag: 'wx' })
}

module.exports = { markerName, taggedDistribution, stampDistribution, releaseTag }
