# Loaded by the hosted Windows experiment to reuse the exact-path Shell and UIA observers.
if (-not $ProbeShellSelection -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Launch the Rust Shell probe through the isolated hosted Windows diagnostic.'
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ExplorerForegroundProbe {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool SetForegroundWindow(IntPtr window);
}
'@

function Invoke-RustRevealProbe([string]$File) {
    $start = [Diagnostics.ProcessStartInfo]::new($env:LOUPIST_READY_VIEW_PROBE, ('"' + $File + '"'))
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    try {
        if (-not $process.Start()) { throw 'Could not start the Rust diagnostic process.' }
        $null = $process.Handle
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        $finished = $process.WaitForExit(15000)
        if (-not $finished) { $process.Kill(); $null = $process.WaitForExit(3000) }
        return [ordered]@{
            timedOut = -not $finished
            exitCode = if ($finished) { $process.ExitCode } else { $null }
            stdout = if ($stdout.Wait(1500)) { $stdout.GetAwaiter().GetResult() } else { $null }
            stderr = if ($stderr.Wait(1500)) { $stderr.GetAwaiter().GetResult() } else { $null }
        }
    } finally {
        $process.Dispose()
    }
}

function Get-ProbeExplorerHandles($Shell, [string]$Folder) {
    $comparison = [StringComparer]::OrdinalIgnoreCase
    foreach ($window in $Shell.Windows()) {
        try {
            if (-not $comparison.Equals([IO.Path]::GetFileName($window.FullName), 'explorer.exe')) { continue }
            if ($comparison.Equals((Normalize-ShellPath $window.Document.Folder.Self.Path), $Folder)) {
                [long]$window.HWND
            }
        } catch {
            # Explorer can replace the view during navigation.
        }
    }
}

function Read-OldWindowSelection($Shell, [long]$Handle, [string]$Marker, [string]$Fixture) {
    $comparison = [StringComparer]::OrdinalIgnoreCase
    $markerPath = Normalize-ShellPath $Marker
    $fixturePath = Normalize-ShellPath $Fixture
    $folder = [IO.Path]::GetDirectoryName($markerPath)
    $counts = [ordered]@{ viewFound = $false; selectedItems = 0; markerSelected = 0; targetSelected = 0 }
    foreach ($window in $Shell.Windows()) {
        try {
            if ([long]$window.HWND -ne $Handle -or
                -not $comparison.Equals([IO.Path]::GetFileName($window.FullName), 'explorer.exe')) { continue }
            $view = $window.Document
            if (-not $comparison.Equals((Normalize-ShellPath $view.Folder.Self.Path), $folder)) { continue }
            foreach ($item in $view.SelectedItems()) {
                $counts.selectedItems++
                $path = Normalize-ShellPath $item.Path
                if ($comparison.Equals($path, $markerPath)) { $counts.markerSelected++ }
                if ($comparison.Equals($path, $fixturePath)) { $counts.targetSelected++ }
            }
            $counts.viewFound = $true
            break
        } catch {
            # An unavailable old view is reported separately from a selection change.
        }
    }
    return $counts
}

function Test-OnlyOldMarker($Counts) {
    return ($Counts.viewFound -and $Counts.selectedItems -eq 1 -and
        $Counts.markerSelected -eq 1 -and $Counts.targetSelected -eq 0)
}

function Measure-StableForegroundReveal($Shell, [string]$File, [string]$Scenario, $Receipt) {
    $folder = [IO.Path]::GetDirectoryName((Normalize-ShellPath $File))
    $handle = [ExplorerForegroundProbe]::GetForegroundWindow()
    $Receipt.foregroundHwnd = $handle.ToInt64()
    $Receipt.foregroundVisible = [ExplorerForegroundProbe]::IsWindowVisible($handle)
    $Receipt.foregroundIsTargetExplorer = (Get-ProbeExplorerHandles $Shell $folder) -contains $Receipt.foregroundHwnd
    if (-not $Receipt.foregroundVisible -or -not $Receipt.foregroundIsTargetExplorer) { return $false }

    foreach ($sample in 1, 2) {
        $key = $Scenario + 'ForegroundObservation' + $sample
        $null = Measure-ExplorerSelection $File $key $Receipt.foregroundHwnd
        $counts = $evidence[$key]
        if ($counts.matchingSelectedPaths -gt 0 -and $counts.uiaExactSelectionWindows -gt 0 -and
            [ExplorerForegroundProbe]::GetForegroundWindow() -eq $handle) {
            $Receipt.matchingForegroundSamples++
        }
    }
    return ($Receipt.matchingForegroundSamples -eq 2)
}

$evidence = [ordered]@{
    sourceSha256 = $env:LOUPIST_READY_VIEW_SHA256
    session = (Get-Process -Id $PID).SessionId
    userInteractive = [Environment]::UserInteractive
    windowsVersion = [Environment]::OSVersion.Version.ToString()
    architecture = $env:PROCESSOR_ARCHITECTURE
    cases = [ordered]@{}
    passed = $false
}

$scratch = Join-Path $env:RUNNER_TEMP ('rust-ready-view-' + [guid]::NewGuid().ToString('N'))
try {
    $shell = New-Object -ComObject Shell.Application
    foreach ($scenario in @('newFolder', 'alreadyOpenFolder', 'twoWindowsSameFolder')) {
        $receipt = [ordered]@{
            alreadyOpen = $false; rust = $null; witnessedByBoth = $false; error = $null
            foregroundHwndBeforeRust = $null; foregroundHwndAfterRust = $null
            foregroundHwnd = $null; foregroundVisible = $false; foregroundIsTargetExplorer = $false
            matchingForegroundSamples = 0
        }
        $evidence.cases[$scenario] = $receipt
        try {
            $folder = Join-Path $scratch ("파일 선택 QA " + $scenario)
            $null = New-Item -ItemType Directory -Path $folder -Force
            $fixture = Join-Path $folder '선택할 파일 QA.txt'
            [IO.File]::WriteAllText($fixture, 'Synthetic Rust adapter fixture')
            if ($scenario -ne 'newFolder') {
                $shell.Open($folder)
                $view = Find-ExplorerFixtureView $fixture
                $receipt.alreadyOpen = [bool]$view
                if (-not $view) { $receipt.error = 'fixture-view-not-ready'; continue }
            }

            if ($scenario -eq 'twoWindowsSameFolder') {
                $receipt['twoWindowsReady'] = $false
                $receipt['duplicateBaselineReady'] = $false
                $receipt['oldWindowUnchanged'] = $null
                $receipt['oldHwnd'] = $view.Handle
                $receipt['intendedForegroundHwnd'] = $null
                $marker = Join-Path $folder '이전 선택 QA.txt'
                [IO.File]::WriteAllText($marker, 'Synthetic old-window selection')
                $oldView = Find-ExplorerFixtureView $marker
                if (-not $oldView -or $oldView.Handle -ne $view.Handle) { $receipt.error = 'old-window-fixture-not-ready'; continue }
                Select-ExplorerFixture $oldView
                $null = Measure-ExplorerSelection $marker 'oldWindowBeforeOpeningSecond' $oldView.Handle
                $explorer = Join-Path ([Environment]::GetFolderPath('Windows')) 'explorer.exe'
                Start-Process -FilePath $explorer -ArgumentList ('/n,"' + $folder + '"')
                $folderPath = Normalize-ShellPath $folder
                $views = Wait-Observation {
                    $handles = @(Get-ProbeExplorerHandles $shell $folderPath | Sort-Object -Unique)
                    if ($handles.Count -ge 2 -and $handles -contains $oldView.Handle) {
                        return [pscustomobject]@{ Handles = $handles }
                    }
                }
                $receipt.twoWindowsReady = [bool]$views
                if (-not $views) { $receipt.error = 'second-folder-window-not-observed'; continue }
                $otherHandles = [Collections.Generic.HashSet[long]]::new()
                foreach ($handle in $views.Handles) {
                    if ($handle -ne $receipt.oldHwnd) { $null = $otherHandles.Add($handle) }
                }
                $second = [ExplorerForegroundProbe]::GetForegroundWindow().ToInt64()
                if (-not $otherHandles.Contains($second)) { $second = @($otherHandles | Sort-Object)[0] }
                $receipt.intendedForegroundHwnd = $second
                $oldView = Find-ExplorerFixtureView $marker $otherHandles
                if (-not $oldView -or $oldView.Handle -ne $receipt.oldHwnd) {
                    $receipt.error = 'old-window-fixture-not-ready-after-second'; continue
                }
                # SVSI_SELECT | SVSI_DESELECTOTHERS | SVSI_ENSUREVISIBLE, without requesting focus.
                $oldView.View.SelectItem($oldView.Item, (0x1 -bor 0x4 -bor 0x8)) | Out-Null
                if ([ExplorerForegroundProbe]::GetForegroundWindow().ToInt64() -ne $second) {
                    $null = [ExplorerForegroundProbe]::SetForegroundWindow([IntPtr]::new([long]$second))
                }
                $null = Wait-Observation {
                    [ExplorerForegroundProbe]::GetForegroundWindow().ToInt64() -eq $second -and
                        (Test-OnlyOldMarker (Read-OldWindowSelection $shell $receipt.oldHwnd $marker $fixture))
                } 4
                $evidence['oldWindowImmediatelyBefore'] = Read-OldWindowSelection $shell $receipt.oldHwnd $marker $fixture
                $receipt.foregroundHwndBeforeRust = [ExplorerForegroundProbe]::GetForegroundWindow().ToInt64()
                $receipt.duplicateBaselineReady = $receipt.foregroundHwndBeforeRust -eq $second -and
                    (Test-OnlyOldMarker $evidence.oldWindowImmediatelyBefore)
                if (-not $receipt.duplicateBaselineReady) {
                    $receipt.error = 'distinct-foreground-and-old-marker-not-established'; continue
                }
            } else {
                $receipt.foregroundHwndBeforeRust = [ExplorerForegroundProbe]::GetForegroundWindow().ToInt64()
            }

            $receipt.rust = Invoke-RustRevealProbe $fixture
            $receipt.foregroundHwndAfterRust = [ExplorerForegroundProbe]::GetForegroundWindow().ToInt64()
            if ($scenario -eq 'twoWindowsSameFolder') {
                $evidence['oldWindowImmediatelyAfter'] = Read-OldWindowSelection $shell $receipt.oldHwnd $marker $fixture
            }
            $receipt.witnessedByBoth = Measure-StableForegroundReveal $shell $fixture $scenario $receipt
            if ($scenario -eq 'twoWindowsSameFolder') {
                $evidence['oldWindowAfterSettled'] = Read-OldWindowSelection $shell $receipt.oldHwnd $marker $fixture
                if ($evidence.oldWindowImmediatelyAfter.viewFound -and $evidence.oldWindowAfterSettled.viewFound) {
                    $receipt.oldWindowUnchanged = $receipt.foregroundHwndAfterRust -ne $receipt.oldHwnd -and
                        $receipt.foregroundHwnd -ne $receipt.oldHwnd -and
                        (Test-OnlyOldMarker $evidence.oldWindowImmediatelyAfter) -and
                        (Test-OnlyOldMarker $evidence.oldWindowAfterSettled)
                } else {
                    $receipt.error = 'old-window-after-reveal-unobserved'
                }
            }
        } catch {
            $receipt.error = $_.Exception.GetType().Name
        }
    }
    $passing = @('newFolder', 'alreadyOpenFolder' | Where-Object {
        $case = $evidence.cases[$_]
        $case.rust -and $null -ne $case.rust.exitCode -and $case.rust.exitCode -eq 0 -and $case.witnessedByBoth
    })
    $optional = $evidence.cases.twoWindowsSameFolder
    $evidence.passed = $passing.Count -eq 2 -and (-not $optional.duplicateBaselineReady -or
        ($optional.rust -and $null -ne $optional.rust.exitCode -and $optional.rust.exitCode -eq 0 -and
            $optional.witnessedByBoth -and $optional.oldWindowUnchanged))
} catch {
    $evidence['error'] = $_.Exception.GetType().Name
} finally {
    $result = $evidence | ConvertTo-Json -Depth 6
    $result | Set-Content -LiteralPath (Join-Path $EvidenceDirectory 'windows-ready-view.json') -Encoding UTF8
    Write-Output $result
}
if (-not $evidence.passed) { exit 1 }
