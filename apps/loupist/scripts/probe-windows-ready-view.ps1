# Loaded by the hosted Windows experiment to reuse the exact-path Shell and UIA observers.
if (-not $ProbeShellSelection -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Launch the Rust Shell probe through the isolated hosted Windows diagnostic.'
}

function Invoke-RustRevealProbe([string]$File, [string]$OutputDirectory) {
    $stdout = Join-Path $OutputDirectory 'rust-stdout.txt'
    $stderr = Join-Path $OutputDirectory 'rust-stderr.txt'
    $process = Start-Process -FilePath $env:LOUPIST_READY_VIEW_PROBE -ArgumentList ('"' + $File + '"') `
        -NoNewWindow -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
    try {
        $finished = $process.WaitForExit(15000)
        if (-not $finished) { $process.Kill(); $null = $process.WaitForExit(3000) }
        return [ordered]@{
            timedOut = -not $finished
            exitCode = if ($finished) { $process.ExitCode } else { $null }
            stdout = Get-Content -LiteralPath $stdout -Raw
            stderr = Get-Content -LiteralPath $stderr -Raw
        }
    } finally {
        $process.Dispose()
    }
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
    foreach ($scenario in @('newFolder', 'alreadyOpenFolder')) {
        $receipt = [ordered]@{ alreadyOpen = $false; rust = $null; witnessedByBoth = $false; error = $null }
        $evidence.cases[$scenario] = $receipt
        try {
            $folder = Join-Path $scratch ("파일 선택 QA " + $scenario)
            $null = New-Item -ItemType Directory -Path $folder -Force
            $fixture = Join-Path $folder '선택할 파일 QA.txt'
            [IO.File]::WriteAllText($fixture, 'Synthetic Rust adapter fixture')
            if ($scenario -eq 'alreadyOpenFolder') {
                $shell.Open($folder)
                $view = Find-ExplorerFixtureView $fixture
                $receipt.alreadyOpen = [bool]$view
                if (-not $view) { $receipt.error = 'fixture-view-not-ready'; continue }
            }

            $receipt.rust = Invoke-RustRevealProbe $fixture $folder
            $observationKey = $scenario + 'Observation'
            $receipt.witnessedByBoth = [bool](Wait-Observation {
                $null = Measure-ExplorerSelection $fixture $observationKey
                $counts = $evidence[$observationKey]
                $counts.matchingSelectedPaths -gt 0 -and $counts.uiaExactSelectionWindows -gt 0
            } 15)
        } catch {
            $receipt.error = $_.Exception.GetType().Name
        }
    }
    $passing = @($evidence.cases.Values | Where-Object {
        $_.rust -and $_.rust.exitCode -eq 0 -and $_.witnessedByBoth
    })
    $evidence.passed = $passing.Count -eq 2
} catch {
    $evidence['error'] = $_.Exception.GetType().Name
} finally {
    $result = $evidence | ConvertTo-Json -Depth 6
    $result | Set-Content -LiteralPath (Join-Path $EvidenceDirectory 'windows-ready-view.json') -Encoding UTF8
    Write-Output $result
}
if (-not $evidence.passed) { exit 1 }
