# Observe the installed WebView2 onboarding control without sending input.
param([Parameter(Mandatory = $true)][int]$AppProcessId)
$ErrorActionPreference = "Stop"
try {
    if ($env:GITHUB_ACTIONS -ne "true") { throw "Disposable Actions runner required." }
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $app = Get-Process -Id $AppProcessId
    $start = $app.StartTime.ToUniversalTime()
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    $uia = [System.Windows.Automation.AutomationElement]
    $checkbox = [System.Windows.Automation.PropertyCondition]::new(
        $uia::ControlTypeProperty, [System.Windows.Automation.ControlType]::CheckBox)
    $windowMs = $null
    while (-not $app.HasExited -and [DateTime]::UtcNow -lt $deadline) {
        $app.Refresh()
        if ($app.MainWindowHandle -ne [IntPtr]::Zero) {
            if ($null -eq $windowMs) { $windowMs = [int]([DateTime]::UtcNow - $start).TotalMilliseconds }
            $window = $uia::FromHandle($app.MainWindowHandle)
            $boxes = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $checkbox)
            foreach ($box in $boxes) {
                if ($box.Current.Name -in @("I understand", "이해했습니다") -and
                    $box.Current.IsEnabled -and -not $box.Current.IsOffscreen) {
                    $elapsed = [int]([DateTime]::UtcNow - $start).TotalMilliseconds
                    Write-Output "Windows startup observation: windowMs=$windowMs firstUsableObservedMs=$elapsed targetMs=3000; rendered onboarding checkbox visible and enabled. Logo paint unavailable through UI Automation."
                    return
                }
            }
        }
        Start-Sleep -Milliseconds 75
    }
    Write-Output "Windows startup observation: windowMs=$windowMs; first-usable control and logo timing unavailable."
} catch {
    Write-Output "Windows startup observation unavailable: $($_.Exception.GetType().Name)."
}
