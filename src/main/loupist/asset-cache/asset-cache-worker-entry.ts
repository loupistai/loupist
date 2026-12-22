import { parentPort, workerData } from 'node:worker_threads'
import { assetDatabase } from './database'
import type { Request, Reply } from './store'

const port = parentPort
if (port) {
  const cache = assetDatabase(workerData.directory)
  port.on('message', async (request: Request) => {
    const reply: Reply = { id: request.id }
    try {
      if (request.op === 'close') {
        cache.close()
        reply.rows = []
      } else {
        Object.assign(reply, await cache.run(request, request.cancelled))
      }
    } catch {
      // Never send database paths or query text to a caller on failure.
    }
    port.postMessage(reply)
  })
  port.once('close', cache.close)
}
