type Message<Request> = { id: number; request?: Request }
type Reply<Result> = { id: number; result: Result | null }

// Only the running pane spends its watchdog budget. Each client already coalesces subsequent frames.
export function chartWorkerPool<Request, Result>(spawn: () => Worker, timeout?: number) {
  let worker: Worker | undefined
  let watchdog: ReturnType<typeof setTimeout> | undefined
  let serial = 0
  const clients = new Map<number, (failed: boolean) => void>()
  type Job = { id: number; request: Request; receive: (result: Result) => void }
  const queued = new Map<number, Job>()
  let active: Job | undefined

  function dispose() {
    clearTimeout(watchdog)
    if (worker) {
      worker.onmessage = worker.onerror = worker.onmessageerror = null
      worker.terminate()
      worker = undefined
    }
    active = undefined
    queued.clear()
    clients.clear()
  }

  function crashed() {
    const owner = active?.id
    const affected = [...clients]
    dispose()
    for (const [id, disconnected] of affected) {
      disconnected(id === owner)
    }
  }

  function complete({ id, result }: Reply<Result>) {
    if (active?.id !== id) {
      return
    }
    clearTimeout(watchdog)
    const { receive } = active
    active = undefined
    const disconnected = clients.get(id)
    if (disconnected) {
      if (result === null) {
        disconnected(true)
      } else {
        receive(result)
      }
    }
    run()
  }

  function run() {
    if (active) {
      return
    }
    active = queued.values().next().value
    if (!active) {
      return
    }
    const { id, request } = active
    queued.delete(id)
    try {
      if (!worker) {
        worker = spawn()
        worker.onmessage = ({ data }: MessageEvent<Reply<Result>>) => complete(data)
        worker.onerror = worker.onmessageerror = crashed
      }
      if (timeout) {
        watchdog = setTimeout(crashed, timeout)
      }
      worker.postMessage({ id, request })
    } catch {
      complete({ id, result: null })
    }
  }

  return (disconnected: (failed: boolean) => void) => {
    const id = ++serial
    clients.set(id, disconnected)
    return {
      send(request: Request, receive: Job['receive']) {
        queued.set(id, { id, request, receive })
        run()
      },
      close() {
        if (!clients.delete(id)) {
          return
        }
        queued.delete(id)
        if (!clients.size) {
          dispose()
        } else {
          worker?.postMessage({ id })
        }
      }
    }
  }
}

export function serveChartWorker<Request, Result>(open: () => (request: Request) => Result) {
  const sessions = new Map<number, (request: Request) => Result>()
  self.onmessage = ({ data: { id, request } }: MessageEvent<Message<Request>>) => {
    if (request === undefined) {
      sessions.delete(id)
      return
    }
    try {
      let calculate = sessions.get(id)
      if (!calculate) {
        calculate = open()
        sessions.set(id, calculate)
      }
      self.postMessage({ id, result: calculate(request) })
    } catch {
      sessions.delete(id)
      self.postMessage({ id, result: null })
    }
  }
}
