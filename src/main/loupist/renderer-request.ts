import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { abortWhenRendererGone } from '../ipc/renderer-requests/renderer-lifetime-abort'

export function rendererRequest<T>(
  channel: string,
  run: (event: IpcMainInvokeEvent, input: unknown, signal: AbortSignal) => Promise<T>
) {
  ipcMain.handle(channel, async (event, input) => {
    const caller = abortWhenRendererGone(event.sender)
    try {
      return await run(event, input, caller.signal)
    } finally {
      caller.dispose()
    }
  })
}
