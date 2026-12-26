const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { chmodSync, copyFileSync, mkdirSync, readFileSync } = require('node:fs')
const { dirname, join, resolve } = require('node:path')

const { knowledgeAddonPath } = require('../../../src/shared/loupist/knowledge-addon-path.ts')
const root = resolve(__dirname, '../../..')
const source = join(root, 'native/loupist-knowledge-node')

function knowledgeDigest(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

async function buildKnowledge(platform, arch, sign) {
  if (
    platform !== process.platform ||
    !['darwin', 'win32'].includes(platform) ||
    arch !== process.arch
  ) {
    throw new Error('Build Knowledge on the target Mac or Windows architecture')
  }
  const file = join(root, knowledgeAddonPath(platform, arch))
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  execFileSync('cargo', ['build', '--locked', '--release', '--target-dir', dir], {
    cwd: source,
    stdio: 'inherit',
    env: platform === 'darwin' ? { ...process.env, MACOSX_DEPLOYMENT_TARGET: '13.4' } : process.env
  })
  if (platform === 'darwin') {
    execFileSync(
      'clang',
      [
        '-mmacosx-version-min=13.4',
        '-O2',
        '-bundle',
        '-undefined',
        'dynamic_lookup',
        '-I',
        resolve(dirname(process.execPath), '../include/node'),
        join(source, 'addon.c'),
        join(dir, 'release/libloupist_knowledge_node.a'),
        '-o',
        file
      ],
      { stdio: 'inherit' }
    )
    // The asar pins the signed bytes, so the outer signer must leave them intact.
    await sign(file)
    chmodSync(file, 0o755)
  } else {
    for (const name of ['addon.c', 'binding.gyp']) {
      copyFileSync(join(source, name), join(dir, name))
    }
    execFileSync(process.execPath, [require.resolve('node-gyp/bin/node-gyp.js'), 'rebuild'], {
      cwd: dir,
      stdio: 'inherit'
    })
    copyFileSync(join(dir, 'build/Release/knowledge.node'), file)
  }
  execFileSync(process.execPath, [
    '-e',
    "if(!['knowledgeV1','knowledgeBinaryV1'].every(key=>typeof require(process.argv[1])[key] === 'function')) process.exit(1)",
    file
  ])
  return { file, digest: knowledgeDigest(file) }
}

if (require.main === module) {
  buildKnowledge(process.platform, process.arch, (file) => {
    execFileSync('codesign', ['--force', '--sign', '-', file])
  }).then(({ file, digest }) => {
    const { knowledgeV1 } = require(file)
    const capabilities = JSON.parse(
      knowledgeV1(JSON.stringify({ session: '', command: { op: 'capabilities' } }))
    ).Ok
    const formats = require('../../../src/shared/loupist/upgrade/formats.json')
    require('node:assert/strict').deepEqual(capabilities, {
      protocol: formats.protocol,
      knowledge: formats.knowledge,
      layouts: require('../../../crates/loupist-knowledge/schema-manifest.json')
    })
    console.log(
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        abi: process.versions.modules,
        napi: process.versions.napi,
        file,
        sha256: digest,
        verifiedLayouts: capabilities.layouts.length
      })
    )
  })
}

module.exports = { buildKnowledge, knowledgeDigest }
