import { randomBytes, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname } from 'node:path'
import { net, type AutoUpdater, type Session } from 'electron'
import type { UpdateProgress } from '../../../shared/loupist/updates'
import {
  consentStaging,
  type DownloadedUpdate,
  type LocalSquirrelFeedHandle
} from '../../updater/mac-install/consent-staging'
import { handleElectronUpdaterProxyLogin } from '../../updater/lifecycle/electron-updater-proxy-session'
import { allowMacAssetRequest, verifyMacZip } from './mac-release'
import type { MacAssets } from './release'

const MAX_REDIRECTS = 5
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000
const PROGRESS_INTERVAL_MS = 100

export type StreamZipOptions = {
  url: string
  destination: string
  expectedSize: number
  session: Session
  signal?: AbortSignal
  onProgress: (progress: UpdateProgress) => void
}

export async function downloadVerifiedZip(options: StreamZipOptions): Promise<string> {
  const { url: initialUrl, destination, expectedSize, session, onProgress } = options
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)])
    : AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
  await mkdir(dirname(destination), { recursive: true })
  const tempPath = `${destination}.download-${randomUUID()}`

  const runRequest = (targetUrl: string, redirects: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (combinedSignal.aborted) {
        reject(combinedSignal.reason ?? new Error('Download cancelled'))
        return
      }
      if (!allowMacAssetRequest(targetUrl, initialUrl)) {
        reject(new Error('Disallowed update asset URL'))
        return
      }
      let settled = false
      let activeWriter: ReturnType<typeof createWriteStream> | undefined
      const request = net.request({ url: targetUrl, session, redirect: 'manual' })
      const finish = (error?: unknown): void => {
        if (settled) {
          return
        }
        settled = true
        combinedSignal.removeEventListener('abort', onAbort)
        if (error !== undefined) {
          activeWriter?.destroy()
          reject(error)
        } else {
          resolve()
        }
      }
      const onAbort = (): void => {
        request.abort()
        finish(combinedSignal.reason ?? new Error('Download cancelled'))
      }
      combinedSignal.addEventListener('abort', onAbort, { once: true })
      request.on('login', (authInfo, callback) => {
        handleElectronUpdaterProxyLogin(authInfo, callback)
      })
      request.on('error', (error) => finish(error))
      request.on('redirect', (statusCode, _method, redirectUrl) => {
        if (![301, 302, 303, 307, 308].includes(statusCode) || redirects >= MAX_REDIRECTS) {
          request.abort()
          finish(new Error('Too many or unsupported update redirects'))
          return
        }
        request.abort()
        let resolved: string
        try {
          resolved = new URL(redirectUrl, targetUrl).toString()
        } catch {
          finish(new Error('Invalid update redirect URL'))
          return
        }
        if (!allowMacAssetRequest(resolved, initialUrl)) {
          finish(new Error('Disallowed update redirect host'))
          return
        }
        runRequest(resolved, redirects + 1).then(
          () => finish(),
          (error) => finish(error)
        )
      })
      request.on('response', (response) => {
        if (response.statusCode !== 200) {
          finish(new Error(`Unexpected update download status: ${response.statusCode}`))
          return
        }
        const writer = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 })
        activeWriter = writer
        let transferred = 0
        const startedAt = Date.now()
        let lastEmit = 0
        const fail = (error: unknown): void => {
          writer.destroy()
          request.abort()
          finish(error)
        }
        const emit = (force = false): void => {
          const now = Date.now()
          if (!force && now - lastEmit < PROGRESS_INTERVAL_MS) {
            return
          }
          lastEmit = now
          const elapsedSec = Math.max(0.001, (now - startedAt) / 1000)
          onProgress({
            percent: Math.min(100, Math.max(0, (transferred / expectedSize) * 100)),
            transferred,
            total: expectedSize,
            bytesPerSecond: Math.round(transferred / elapsedSec)
          })
        }
        writer.on('error', fail)
        response.on('error', fail)
        response.on('data', (chunk: Buffer) => {
          transferred += chunk.byteLength
          if (transferred > expectedSize) {
            fail(new Error('Update download exceeded expected size'))
            return
          }
          if (
            !writer.write(chunk) &&
            'pause' in response &&
            typeof response.pause === 'function' &&
            'resume' in response &&
            typeof response.resume === 'function'
          ) {
            const pause = response.pause.bind(response)
            const resume = response.resume.bind(response)
            pause()
            writer.once('drain', resume)
          }
          emit(false)
        })
        response.on('end', () => {
          if (transferred !== expectedSize) {
            fail(new Error('Incomplete update download'))
            return
          }
          writer.end(() => {
            emit(true)
            finish()
          })
        })
      })
      request.end()
    })

  try {
    await runRequest(initialUrl, 0)
    await rename(tempPath, destination)
    return destination
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function startLocalSquirrelFeed(
  native: Pick<AutoUpdater, 'setFeedURL'>,
  zipPath: string,
  expectedSize: number
): Promise<LocalSquirrelFeedHandle> {
  const pass = randomBytes(48).toString('base64url')
  const authHeader = `Basic ${Buffer.from(`autoupdater:${pass}`, 'ascii').toString('base64')}`
  const assetPath = `/${randomBytes(32).toString('hex')}.zip`
  let served = false
  let closed = false

  const server = createServer((request, response) => {
    const requestUrl = request.url ?? ''
    if (requestUrl === '/') {
      if (request.headers.authorization !== authHeader) {
        response.writeHead(401)
        response.end()
        return
      }
      const address = server.address()
      const base = typeof address === 'object' && address ? `http://127.0.0.1:${address.port}` : ''
      const body = Buffer.from(JSON.stringify({ url: `${base}${assetPath}` }))
      response.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': body.length
      })
      response.end(body)
      return
    }
    if (!requestUrl.startsWith(assetPath)) {
      response.writeHead(404)
      response.end()
      return
    }
    let failed = false
    const stream = createReadStream(zipPath)
    response.on('finish', () => {
      if (!failed && response.writableEnded) {
        served = true
      }
    })
    stream.on('error', () => {
      failed = true
      response.destroy()
    })
    response.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': expectedSize
    })
    stream.pipe(response)
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Could not start local Squirrel feed')
  }
  const feedUrl = `http://127.0.0.1:${address.port}`
  const assetUrl = `${feedUrl}${assetPath}`
  native.setFeedURL({
    url: feedUrl,
    headers: {
      'Cache-Control': 'no-cache',
      Authorization: authHeader
    }
  })
  return {
    feedUrl,
    assetUrl,
    isServed: () => served,
    close: () => {
      if (closed) {
        return
      }
      closed = true
      server.closeAllConnections?.()
      server.close()
    }
  }
}

export function createMacDownloadedUpdate(params: {
  version: string
  assets: MacAssets
  sha512: string
  zipPath: string
  native: AutoUpdater
}): DownloadedUpdate {
  const { version, assets, sha512, zipPath, native } = params
  return consentStaging(
    native,
    () => verifyMacZip(zipPath, assets, sha512),
    () => native.quitAndInstall(),
    {
      version,
      digest: assets.sha256,
      manifestSha256: assets.manifestSha256,
      prepareFeed: () => startLocalSquirrelFeed(native, zipPath, assets.size)
    }
  )
}
