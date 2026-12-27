const { join } = require('node:path')
const product = require('../src/shared/app-lifecycle/identity/loupist-product.json')

function signing(env = process.env) {
  const mode = env.LOUPIST_MAC_SIGN || 'adhoc'
  if (mode !== 'adhoc' && mode !== 'developer-id') {
    throw new Error('LOUPIST_MAC_SIGN must be adhoc or developer-id')
  }
  return { isMacRelease: mode === 'developer-id', macTeamId: env.APPLE_TEAM_ID || 'FX2J28HNK6' }
}

const helpers = new Map([
  ['Orca Computer Use.app', `${product.nativeName} Computer Use.app`],
  ['Orca Menu Bar.app', `${product.nativeName} Menu Bar.app`],
  ['orca-menu-bar', `${product.slug}-menu-bar`]
])

// Only the macOS helper signing block uses upstream names for these three files.
function joinHelperPath(...parts) {
  const leaf = parts.pop()
  return join(...parts, helpers.get(leaf) ?? leaf)
}

function applyOverlay(config, macUsageDescriptions) {
  // Keep the terminal host and the packaged app on the same permission descriptions and .icns.
  config.mac.extendInfo = macUsageDescriptions
  config.mac.extraResources = config.mac.extraResources.filter((entry) => entry.to !== 'Assets.car')
  return require('./loupist-electron-builder.overlay.cjs')(config)
}

module.exports = { signing, joinHelperPath, applyOverlay }
