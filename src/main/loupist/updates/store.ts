import { shell } from 'electron'
import { runProcess } from '@orca/process-host'
import { getSystem32ExePath } from '../../windows/windows-command-paths'

const probe = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$package = [Windows.ApplicationModel.Package,Windows.ApplicationModel,ContentType=WindowsRuntime]::Current
if ($package.Id.Name -ne 'JunhoYoon.Loupist') { exit 1 }
$context = [Windows.Services.Store.StoreContext,Windows.Services.Store,ContentType=WindowsRuntime]::GetDefault()
$update = [Windows.Services.Store.StorePackageUpdate,Windows.Services.Store,ContentType=WindowsRuntime]
$resultType = [System.Collections.Generic.IReadOnlyList[int]].GetGenericTypeDefinition().MakeGenericType([Type[]]@($update))
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and
  $_.GetParameters().Length -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
} | Select-Object -First 1
$operation = $context.GetAppAndOptionalStorePackageUpdatesAsync()
$task = $asTask.MakeGenericMethod([Type[]]@($resultType)).Invoke($null, @($operation))
if (!$task.Wait(12000) -or $null -eq $task.Result) { exit 1 }
if ($task.Result.Count -gt 0) { 'available' } else { 'current' }
`

export const MICROSOFT_STORE_PRODUCT_ID = '9PNDL3CWJSB4'

export const microsoftStore = {
  async check(signal: AbortSignal): Promise<boolean> {
    if (process.platform !== 'win32' || !process.windowsStore) {
      throw new Error('Microsoft Store identity required')
    }
    const result = await runProcess({
      program: getSystem32ExePath('WindowsPowerShell\\v1.0\\powershell.exe'),
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', probe],
      timeoutMs: 15_000,
      maxOutputBytes: 4096,
      killOnOutputLimit: true,
      signal
    })
    const status = result.stdout.trim()
    if (
      result.code !== 0 ||
      result.timedOut ||
      result.outputTruncated ||
      (status !== 'available' && status !== 'current')
    ) {
      throw new Error('Microsoft Store check unavailable')
    }
    return status === 'available'
  },
  open: () => shell.openExternal(`ms-windows-store://pdp/?productid=${MICROSOFT_STORE_PRODUCT_ID}`)
}
