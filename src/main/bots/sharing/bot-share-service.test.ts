import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  BOT_PACKAGE_MANIFEST_PATH,
  BOT_PACKAGE_NEWER_ERROR
} from '../../../shared/bots/bot-package'
import { BOT_SHARE_ERRORS } from '../../../shared/bots/bot-share-errors'
import { SKILL_PACKAGE_CONTENT_TYPE } from '../../../shared/skills/packages/skill-package-manifest'
import { writeSkillTarGzip } from '../../skills/package-archive/skill-package-tar'
import { useBotToolCredentialsRoot } from '../bot-tool-credentials'
import { BotShareCandidates } from './bot-package-export'
import { BOT_TRANSPORT_MANIFEST_PATH, botPackageDigest } from './bot-package-transport'
import { SkillCloudRequestError } from '../../skills/cloud/skill-cloud-request-error'
import { BotShareClient } from './bot-share-client'
import { BotShareService } from './bot-share-service'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orca-bot-share-service-test-'))
  useBotToolCredentialsRoot(join(root, 'credentials'))
})

afterEach(async () => {
  useBotToolCredentialsRoot(null)
  await rm(root, { recursive: true, force: true })
})

function reviewService(client: BotShareClient, response?: Response): BotShareService {
  return new BotShareService({
    client,
    candidates: new BotShareCandidates(join(root, 'candidates')),
    readShareable: async () => {
      throw new Error('unused')
    },
    download: {
      temporaryRoot: join(root, 'downloads'),
      allowedOrigins: ['https://storage.example'],
      requireHttps: true,
      fetcher: async () => {
        if (!response) {
          throw new Error('Unexpected download')
        }
        return response
      }
    }
  })
}

async function newerSchemaArchive(): Promise<{
  bytes: Buffer
  archiveSha256: string
  compressedBytes: number
  botDigest: string
}> {
  const soul = Buffer.from('# Secret Soul Text Should Never Appear In Logs\n', 'utf8')
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, name: 'Future Bot' }), 'utf8')
  const sha = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex')
  const files = [
    {
      path: 'SOUL.md',
      size: soul.length,
      executable: false,
      classification: 'text' as const,
      sha256: sha(soul),
      identitySha256: sha(soul),
      role: 'soul'
    },
    {
      path: BOT_PACKAGE_MANIFEST_PATH,
      size: manifest.length,
      executable: false,
      classification: 'text' as const,
      sha256: sha(manifest),
      identitySha256: sha(manifest),
      role: 'manifest'
    }
  ]
  const botDigest = botPackageDigest(files)
  const transport = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      kind: 'bot',
      packageId: 'pkg_future_1',
      versionId: 'ver_future_1',
      name: 'bot-future',
      displayName: 'Future Bot',
      description: 'Made by a newer Orca',
      createdAt: '2026-12-01T00:00:00Z',
      files,
      botDigest
    }),
    'utf8'
  )
  const archivePath = join(root, 'future.tar.gz')
  const written = await writeSkillTarGzip(archivePath, [
    {
      path: BOT_TRANSPORT_MANIFEST_PATH,
      size: transport.length,
      executable: false,
      bytes: transport
    },
    { path: 'SOUL.md', size: soul.length, executable: false, bytes: soul },
    { path: BOT_PACKAGE_MANIFEST_PATH, size: manifest.length, executable: false, bytes: manifest }
  ])
  return {
    bytes: await readFile(archivePath),
    archiveSha256: written.archiveSha256,
    compressedBytes: written.compressedBytes,
    botDigest
  }
}

it('logs only step and sanitized status or code on review failure without URLs, tokens or contents', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const secretToken = 'secret-grant-token-98765'
  const secretUrl = `https://storage.example/bucket/pkg.tar.gz?X-Goog-Signature=${secretToken}`
  // Supply only this client's replies so hosted sharing stays disabled.
  const offline = async (): Promise<never> => {
    throw new Error('Unexpected hosted request')
  }
  const client = new BotShareClient({ auth: offline, fetcher: offline })
  try {
    client.resolveShare = async () => {
      throw new SkillCloudRequestError(
        503,
        'skill_download_disabled',
        `Blocked ${secretUrl} Bearer ${secretToken}`
      )
    }
    const resolveFail = reviewService(client)
    await expect(resolveFail.review('share_fake_1')).rejects.toThrow(BOT_SHARE_ERRORS.unreachable)
    expect(warn).toHaveBeenCalledTimes(1)
    const resolveLog = String(warn.mock.calls[0]?.[0] ?? '')
    expect(resolveLog).toContain('step=resolve')
    expect(resolveLog).toContain('status=503')
    expect(resolveLog).toContain('code=skill_download_disabled')
    expect(resolveLog).not.toContain('https://')
    expect(resolveLog).not.toContain(secretToken)
    expect(resolveLog).not.toContain('share_fake_1')

    // 2. download failure (wrong content type from signed URL)
    warn.mockClear()
    const archive = await newerSchemaArchive()
    const version = {
      packageId: 'pkg_future_1',
      versionId: 'ver_future_1',
      name: 'bot-future',
      description: 'Made by a newer Orca',
      packageDigest: archive.botDigest,
      archiveSha256: archive.archiveSha256,
      compressedBytes: archive.compressedBytes,
      createdAt: '2026-12-01T00:00:00Z',
      manifest: { displayName: 'Future Bot' },
      publisher: { displayName: 'Alex' },
      publishedAt: '2026-12-01T00:00:00Z'
    }
    const grant = { url: secretUrl, expiresAt: '2099-01-01T00:00:00.000Z' }
    client.resolveShare = async () => version
    client.downloadGrant = async () => ({ grant, version })
    const downloadFail = reviewService(
      client,
      new Response('<html>oops</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' }
      })
    )
    await expect(downloadFail.review('share_fake_2')).rejects.toThrow(
      BOT_SHARE_ERRORS.packageInvalid
    )
    expect(warn).toHaveBeenCalledTimes(1)
    const downloadLog = String(warn.mock.calls[0]?.[0] ?? '')
    expect(downloadLog).toContain('step=download')
    expect(downloadLog).toContain('code=skill-download-content-type-invalid')
    expect(downloadLog).not.toContain('https://')
    expect(downloadLog).not.toContain(secretToken)

    // 2b. download failure (storage HTTP 403 on invalid/expired signed grant -> packageInvalid, 503 -> unreachable)
    warn.mockClear()
    const download403 = reviewService(
      client,
      new Response('<Error><Code>ExpiredToken</Code></Error>', { status: 403 })
    )
    await expect(download403.review('share_fake_403')).rejects.toThrow(
      BOT_SHARE_ERRORS.packageInvalid
    )
    expect(warn).toHaveBeenCalledTimes(1)
    const download403Log = String(warn.mock.calls[0]?.[0] ?? '')
    expect(download403Log).toContain('step=download')
    expect(download403Log).toContain('status=403')
    expect(download403Log).toContain('code=skill-download-transport-failed')
    expect(download403Log).not.toContain('https://')
    expect(download403Log).not.toContain(secretToken)

    warn.mockClear()
    const download503 = reviewService(client, new Response('unavailable', { status: 503 }))
    await expect(download503.review('share_fake_503')).rejects.toThrow(BOT_SHARE_ERRORS.unreachable)
    expect(warn).toHaveBeenCalledTimes(1)
    const download503Log = String(warn.mock.calls[0]?.[0] ?? '')
    expect(download503Log).toContain('step=download')
    expect(download503Log).toContain('status=503')
    expect(download503Log).not.toContain('https://')
    expect(download503Log).not.toContain(secretToken)

    // 3. unpack failure (newer schema archive)
    warn.mockClear()
    const unpackFail = reviewService(
      client,
      new Response(new Uint8Array(archive.bytes), {
        status: 200,
        headers: {
          'content-type': SKILL_PACKAGE_CONTENT_TYPE,
          'content-length': String(archive.compressedBytes)
        }
      })
    )
    await expect(unpackFail.review('share_fake_3')).rejects.toThrow(BOT_PACKAGE_NEWER_ERROR)
    expect(warn).toHaveBeenCalledTimes(1)
    const unpackLog = String(warn.mock.calls[0]?.[0] ?? '')
    expect(unpackLog).toContain('step=unpack')
    expect(unpackLog).toContain(`code=${BOT_PACKAGE_NEWER_ERROR}`)
    expect(unpackLog).not.toContain('https://')
    expect(unpackLog).not.toContain(secretToken)
    expect(unpackLog).not.toContain('Secret Soul Text')

    // 4. arbitrary error message containing URL and token is scrubbed to code=unknown
    warn.mockClear()
    client.resolveShare = async () => {
      throw new Error(`Unexpected error contacting ${secretUrl} token=${secretToken}`)
    }
    const unknownFail = reviewService(client)
    await expect(unknownFail.review('share_fake_4')).rejects.toThrow('Unexpected error')
    expect(warn).toHaveBeenCalledTimes(1)
    const unknownLog = String(warn.mock.calls[0]?.[0] ?? '')
    expect(unknownLog).toContain('step=resolve')
    expect(unknownLog).toContain('code=unknown')
    expect(unknownLog).not.toContain('https://')
    expect(unknownLog).not.toContain(secretToken)
  } finally {
    warn.mockRestore()
  }
})
