import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENT_SESSION_ATTACHMENTS_DIR_NAME } from '../../shared/agent-session/agent-session-attachments'
import { RuntimeClientError } from '../runtime/connection/types'
import { LARK_HANDLERS } from './lark'

const UPLOAD_UUID = '0b0f1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d'

function redactedRefusal(code: 'invalid_argument' | 'invalid_environment') {
  return (error: unknown) =>
    error instanceof RuntimeClientError &&
    error.code === code &&
    error.data === undefined &&
    !/secret|link\.txt|lark-cli-|session-1|cli_1|img_1/.test(error.message)
}

describe('Lark download boundaries', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('refuses returned download paths outside the attachment store, including traversal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lark-cli-escape-'))
    try {
      const outsidePath = join(dir, 'secret.txt')
      writeFileSync(outsidePath, 'secret')
      const storeUploadDir = join(dir, AGENT_SESSION_ATTACHMENTS_DIR_NAME, UPLOAD_UUID)
      mkdirSync(storeUploadDir, { recursive: true })
      const traversalPath = [storeUploadDir, '..', '..', 'secret.txt'].join(sep)
      const outPath = join(dir, 'out.txt')
      vi.stubEnv('ORCA_AGENT_SESSION_ID', 'session-1')
      function download(filePath: string) {
        const call = vi.fn(async () => ({
          ok: true,
          result: {
            ok: true,
            result: {
              download: { id: 'f1', name: 'secret.txt', size: 6, filePath }
            }
          }
        }))
        return LARK_HANDLERS['lark read']({
          flags: new Map([
            ['ref', 'lark:cli_1:oc_1:omt_1:om_1'],
            ['download', 'f1'],
            ['out', outPath]
          ]),
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only call and isRemote are accessed.
          client: { call, isRemote: false } as never,
          cwd: dir,
          json: false
        })
      }
      for (const badPath of [outsidePath, traversalPath]) {
        await expect(download(badPath)).rejects.toSatisfy(redactedRefusal('invalid_argument'))
        expect(existsSync(outPath)).toBe(false)
      }
      const committed = join(storeUploadDir, 'secret.txt')
      writeFileSync(committed, 'public')
      await download(committed)
      expect(readFileSync(outPath, 'utf8')).toBe('public')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')(
    'refuses a symlink inside the attachment store that escapes outside it',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'lark-cli-symlink-'))
      try {
        const outsidePath = join(dir, 'secret.txt')
        writeFileSync(outsidePath, 'secret')
        const storeUploadDir = join(dir, AGENT_SESSION_ATTACHMENTS_DIR_NAME, UPLOAD_UUID)
        mkdirSync(storeUploadDir, { recursive: true })
        const symlinkPath = join(storeUploadDir, 'link.txt')
        symlinkSync(outsidePath, symlinkPath)
        const outPath = join(dir, 'out.txt')
        vi.stubEnv('ORCA_AGENT_SESSION_ID', 'session-1')
        const call = vi.fn(async () => ({
          ok: true,
          result: {
            ok: true,
            result: {
              download: { id: 'f1', name: 'secret.txt', size: 6, filePath: symlinkPath }
            }
          }
        }))
        await expect(
          LARK_HANDLERS['lark read']({
            flags: new Map([
              ['ref', 'lark:cli_1:oc_1:omt_1:om_1'],
              ['download', 'f1'],
              ['out', outPath]
            ]),
            // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only call and isRemote are accessed.
            client: { call, isRemote: false } as never,
            cwd: dir,
            json: false
          })
        ).rejects.toSatisfy(redactedRefusal('invalid_argument'))
        expect(existsSync(outPath)).toBe(false)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it('refuses remote Lark downloads before RPC', async () => {
    vi.stubEnv('ORCA_AGENT_SESSION_ID', 'session-1')
    const call = vi.fn()
    await expect(
      LARK_HANDLERS['lark read']({
        flags: new Map([
          ['ref', 'lark:cli_1:oc_1:omt_1:om_1'],
          ['download', 'img_1']
        ]),
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only call and isRemote are accessed.
        client: { call, isRemote: true } as never,
        cwd: process.cwd(),
        json: false
      })
    ).rejects.toSatisfy(redactedRefusal('invalid_environment'))
    expect(call).not.toHaveBeenCalled()
  })
})
