param(
    [Parameter(Mandatory = $true)]
    [string]$Installer,

    [Parameter(Mandatory = $true)]
    [string]$ExpectedVersion,

    [switch]$RequireDistributionSigning,

    [switch]$Qa,

    [switch]$Distribution
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Assert-X64Pe([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    $reader = [IO.BinaryReader]::new($stream)
    try {
        if ($reader.ReadUInt16() -ne 0x5A4D) {
            throw "$Path is not a PE executable."
        }
        $stream.Position = 0x3C
        $peOffset = $reader.ReadUInt32()
        $stream.Position = $peOffset
        if ($reader.ReadUInt32() -ne 0x00004550) {
            throw "$Path has an invalid PE signature."
        }
        if ($reader.ReadUInt16() -ne 0x8664) {
            throw "$Path is not an x86_64 PE executable."
        }
    } finally {
        $reader.Dispose()
        $stream.Dispose()
    }
}

function Assert-WindowsGuiPe([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    $reader = [IO.BinaryReader]::new($stream)
    try {
        if ($reader.ReadUInt16() -ne 0x5A4D) {
            throw "$Path is not a PE executable."
        }
        $stream.Position = 0x3C
        $peOffset = $reader.ReadUInt32()
        $stream.Position = $peOffset
        if ($reader.ReadUInt32() -ne 0x00004550) {
            throw "$Path has an invalid PE signature."
        }
        if ($reader.ReadUInt16() -ne 0x8664) {
            throw "$Path is not an x86_64 PE executable."
        }
        $stream.Position = $peOffset + 24
        if ($reader.ReadUInt16() -ne 0x020B) {
            throw "$Path is not a PE32+ executable."
        }
        $stream.Position = $peOffset + 92
        $subsystem = $reader.ReadUInt16()
        if ($subsystem -ne 2) {
            throw "$Path must target the Windows GUI subsystem (2), found $subsystem."
        }
    } finally {
        $reader.Dispose()
        $stream.Dispose()
    }
}

function Assert-Authenticode([string]$Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
        throw "Authenticode verification failed for $Path`: $($signature.StatusMessage)"
    }
}

function Invoke-CheckedProcess(
    [string]$Path,
    [string[]]$Arguments,
    [int]$TimeoutSeconds = 300
) {
    if ($TimeoutSeconds -lt 1) {
        throw "Process timeout must be positive."
    }
    $startInfo = [Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $Path
    $startInfo.UseShellExecute = $false
    foreach ($argument in $Arguments) {
        $startInfo.ArgumentList.Add($argument)
    }
    $process = [Diagnostics.Process]::Start($startInfo)
    if ($null -eq $process) {
        throw "Failed to start process: $Path"
    }
    try {
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
            try {
                $process.Kill($true)
            } catch [InvalidOperationException] {
                # The process exited between the timeout and the kill attempt.
            }
            if (-not $process.WaitForExit(10000)) {
                throw "Timed-out process tree could not be stopped: $Path"
            }
            throw "Process exceeded the $TimeoutSeconds-second limit: $Path"
        }
        if ($process.ExitCode -ne 0) {
            throw "Process exited with code $($process.ExitCode): $Path"
        }
    } finally {
        $process.Dispose()
    }
}

function Assert-SameFile([string]$Expected, [string]$Actual) {
    if (-not (Test-Path -LiteralPath $Expected -PathType Leaf) -or
        -not (Test-Path -LiteralPath $Actual -PathType Leaf)) {
        throw "File comparison input is missing: $Expected / $Actual"
    }
    $expectedHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Expected).Hash
    $actualHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Actual).Hash
    if ($expectedHash -ne $actualHash) {
        throw "Packaged file differs from its source: $Actual"
    }
}

function Test-InstalledRestart([string]$Binary, [string]$Product, [string]$ProfileDirectory, [string]$Python, [switch]$WorkspaceQa) {
    if ($env:GITHUB_ACTIONS -ne "true") {
        throw "The desktop restart smoke requires a disposable GitHub Actions runner."
    }
    $catalog = Join-Path $profileDirectory "catalog.sqlite3"
    if (Test-Path -LiteralPath $profileDirectory) {
        throw "The installed desktop smoke requires a fresh app profile."
    }

    $created = $null
    try {
        foreach ($launch in 1..2) {
            $startInfo = [Diagnostics.ProcessStartInfo]::new($Binary)
            $startInfo.WorkingDirectory = $env:RUNNER_TEMP
            $startInfo.UseShellExecute = $false
            $app = [Diagnostics.Process]::Start($startInfo)
            if ($null -eq $app) { throw "Failed to start the installed app." }
            $observer = $null
            try {
                # Windows PowerShell loads the system UI Automation assemblies.
                # Its observation clock includes observer and accessibility startup.
                $probe = [Diagnostics.ProcessStartInfo]::new(
                    (Join-Path ([Environment]::SystemDirectory) "WindowsPowerShell/v1.0/powershell.exe"))
                $probe.UseShellExecute = $false
                $probe.CreateNoWindow = $true
                foreach ($argValue in @("-NoProfile", "-NonInteractive", "-File",
                        (Join-Path $PSScriptRoot "measure-windows-startup.ps1"), "-AppProcessId", "$($app.Id)")) {
                    $probe.ArgumentList.Add($argValue)
                }
                $observer = [Diagnostics.Process]::Start($probe)
                $deadline = [DateTime]::UtcNow.AddSeconds(120)
                while ($true) {
                    if ($app.HasExited) {
                        throw "The app exited before its window and catalog were ready (exit $($app.ExitCode))."
                    }
                    $app.Refresh()
                    if ($app.MainWindowHandle -ne [IntPtr]::Zero -and $app.MainWindowTitle -eq $Product -and
                        (Test-Path -LiteralPath $catalog -PathType Leaf)) {
                        $webview = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($app.Id) AND Name = 'msedgewebview2.exe'"
                        if ($webview) { break }
                    }
                    if ([DateTime]::UtcNow -ge $deadline) {
                        throw "The installed app did not open its window, WebView2 and catalog within 120 seconds."
                    }
                    Start-Sleep -Milliseconds 500
                }

                $catalogCreated = (Get-Item -LiteralPath $catalog).CreationTimeUtc
                if ($launch -eq 2 -and $catalogCreated -ne $created) {
                    throw "The catalog was replaced on restart."
                }
                $created = $catalogCreated
                if (-not $observer.WaitForExit(12000)) {
                    $observer.Kill($true)
                    $observer.WaitForExit()
                    Write-Host "Windows first-usable timing unavailable: UI Automation observer deadline."
                }
                if (-not $app.CloseMainWindow() -or -not $app.WaitForExit(20000) -or $app.ExitCode -ne 0) {
                    throw "The installed app did not close cleanly."
                }
                Invoke-CheckedProcess $Python @(
                    "-c",
                    "import pathlib, sqlite3, sys; catalog = pathlib.Path(sys.argv[1]).as_uri(); connection = sqlite3.connect(catalog + '?mode=ro', uri=True); assert connection.execute('PRAGMA quick_check').fetchone() == ('ok',); connection.execute('SELECT count(*) FROM loupist_profiles').fetchone()",
                    $catalog
                ) 15
                Write-Host "Installed $Product launch $launch passed: native window, WebView2, catalog, clean exit."
            } finally {
                if ($null -ne $observer) {
                    if (-not $observer.HasExited) { $observer.Kill($true); $observer.WaitForExit() }
                    $observer.Dispose()
                }
                if (-not $app.HasExited) {
                    $app.Kill($true)
                    if (-not $app.WaitForExit(10000)) {
                        throw "The timed-out app process could not be stopped."
                    }
                }
                $app.Dispose()
            }
        }
        if ($WorkspaceQa) {
            Invoke-CheckedProcess $Binary @("--check-windows-workspace") 480
            $receipt = Join-Path $profileDirectory "windows-workspace-qa.json"
            $observed = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json
            if ($observed.run_python.stdout -cne "42" -or
                $observed.run_python.'outputs/result.txt' -cne "42" -or
                $observed.run_python.timeout_status -cne "timed_out" -or
                $observed.run_python.'outputs/before-timeout.txt' -cne "saved" -or
                $observed.workspace_workbook_read.sheet -cne "Comparison" -or
                $observed.workspace_workbook_read.B2 -cne "12,000") {
                throw "Installed Windows host results differ from the synthetic fixtures."
            }
            Copy-Item -LiteralPath $receipt -Destination (Join-Path $env:RUNNER_TEMP "windows-workspace-qa.json")
            Write-Host "Installed run_python returned 42 and wrote 42 to outputs/result.txt. Installed workspace_workbook_read returned Comparison!B2 = 12,000."
        }
    } finally {
        if (Test-Path -LiteralPath $profileDirectory) {
            Remove-Item -LiteralPath $profileDirectory -Recurse -Force
        }
    }
}

function Get-IsolatedInstallationCleanupState(
    [string]$InstallRoot,
    [string]$UninstallRegistryPath,
    [string]$ProductRegistryPath
) {
    $remaining = [System.Collections.Generic.List[string]]::new()
    if (Test-Path -LiteralPath $InstallRoot) {
        $remaining.Add("install root: $InstallRoot")
        $installedItems = @(Get-ChildItem -LiteralPath $InstallRoot -Recurse -Force)
        if ($installedItems.Count -ne 0) {
            $sample = @(
                $installedItems |
                    Select-Object -First 20 |
                    ForEach-Object { [IO.Path]::GetRelativePath($InstallRoot, $_.FullName) }
            )
            $suffix = if ($installedItems.Count -gt $sample.Count) {
                " (and $($installedItems.Count - $sample.Count) more)"
            } else {
                ""
            }
            $remaining.Add("remaining install paths: $($sample -join ', ')$suffix")
        }
    }
    if (Test-Path -LiteralPath $UninstallRegistryPath) {
        $remaining.Add("uninstall registry: $UninstallRegistryPath")
    }
    if (Test-Path -LiteralPath $ProductRegistryPath) {
        $remaining.Add("product registry: $ProductRegistryPath")
    }
    return $remaining
}

function Wait-ForIsolatedInstallationCleanup(
    [string]$InstallRoot,
    [string]$UninstallRegistryPath,
    [string]$ProductRegistryPath
) {
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while ((Test-Path -LiteralPath $InstallRoot) -or
           (Test-Path -LiteralPath $UninstallRegistryPath) -or
           (Test-Path -LiteralPath $ProductRegistryPath)) {
        if ([DateTime]::UtcNow -ge $deadline) {
            $remaining = @(Get-IsolatedInstallationCleanupState `
                $InstallRoot `
                $UninstallRegistryPath `
                $ProductRegistryPath)
            if ($remaining.Count -eq 0) {
                return
            }
            throw "Final package check did not remove the isolated installation. $($remaining -join '; ')"
        }
        Start-Sleep -Milliseconds 250
    }
}

if (-not $IsWindows -or -not [Environment]::Is64BitOperatingSystem) {
    throw "Final NSIS package inspection requires 64-bit Windows."
}
if ($ExpectedVersion -notmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-rc\.[1-9][0-9]*)?$') {
    throw "Expected version must be canonical X.Y.Z or X.Y.Z-rc.N."
}

if ($Qa -and ($Distribution -or $RequireDistributionSigning)) {
    throw "QA and distribution inspection are mutually exclusive."
}
if ($Distribution -and $env:GITHUB_ACTIONS -ne "true") {
    throw "Distribution inspection requires a disposable GitHub Actions runner."
}

$scriptDir = $PSScriptRoot
$appRoot = Split-Path -Parent $scriptDir
$repoRoot = (Resolve-Path (Join-Path $appRoot "..\..")).Path
$tauriConfigPath = Join-Path $appRoot "src-tauri\tauri.conf.json"
$tauriConfig = Get-Content -LiteralPath $tauriConfigPath -Raw | ConvertFrom-Json
$productName = [string]$tauriConfig.productName
if ($Qa) {
    $qaConfig = Get-Content -LiteralPath (Join-Path $appRoot "src-tauri\tauri.windows-qa.conf.json") -Raw |
        ConvertFrom-Json
    $productName = [string]$qaConfig.productName
}
$publisher = [string]$tauriConfig.bundle.publisher
$bundleIdentifier = [string]$tauriConfig.identifier
$expectedProduct = if ($Qa) { "Loupist Windows QA" } else { "Loupist" }
if ($productName -ne $expectedProduct -or
    $publisher -ne "Loupist" -or
    $bundleIdentifier -ne "com.monarchjuno.loupist" -or
    $tauriConfig.bundle.windows.nsis.installMode -ne "currentUser" -or
    $tauriConfig.version -ne $ExpectedVersion) {
    throw "Tauri Windows package identity does not match the expected product."
}

$resolvedInstaller = (Resolve-Path -LiteralPath $Installer).Path
$installerItem = Get-Item -LiteralPath $resolvedInstaller -Force
if ($installerItem.PSIsContainer -or
    ($installerItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "Installer must be a regular file."
}
$installerVersion = $installerItem.VersionInfo
if ($installerVersion.ProductName -ne $productName -or
    $installerVersion.FileDescription -ne $productName -or
    $installerVersion.ProductVersion -ne $ExpectedVersion) {
    throw "NSIS installer version resources do not match Loupist $ExpectedVersion."
}
if ($RequireDistributionSigning) {
    Assert-Authenticode $resolvedInstaller
} elseif ($Distribution -and (Get-AuthenticodeSignature -LiteralPath $resolvedInstaller).Status -ne 'NotSigned') {
    throw "Expected the distribution installer to have Authenticode status NotSigned."
}

$pythonBinary = (Get-Command python -ErrorAction Stop).Source
if ((& $pythonBinary -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")') -ne "3.12") {
    throw "Python 3.12 is required for installed sidecar smoke checks."
}

$uninstallRegistryPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$productName"
$publisherRegistryPath = "HKCU:\Software\$publisher"
$productRegistryPath = "HKCU:\Software\$publisher\$productName"
if ((Test-Path -LiteralPath $uninstallRegistryPath) -or
    (Test-Path -LiteralPath $productRegistryPath)) {
    throw "Refusing to replace an existing Loupist installation."
}
$publisherRegistryExisted = Test-Path -LiteralPath $publisherRegistryPath

$temporaryParent = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$temporaryParent = (Resolve-Path -LiteralPath $temporaryParent).Path
$installRoot = Join-Path $temporaryParent ("loupist-installed-한글-" + [guid]::NewGuid().ToString("N"))
if (Test-Path -LiteralPath $installRoot) {
    throw "Generated install root already exists."
}
if ($installRoot -match '\s') {
    throw "NSIS /D qualification path must not contain whitespace: $installRoot"
}

$startMenu = [Environment]::GetFolderPath("Programs")
$startLink = Join-Path $startMenu "$productName.lnk"
$desktopLink = Join-Path ([Environment]::GetFolderPath("DesktopDirectory")) "$productName.lnk"
if ($Distribution -and ((Test-Path -LiteralPath $startLink) -or (Test-Path -LiteralPath $desktopLink))) {
    throw "A Loupist shortcut already exists on the runner."
}

$installStarted = $false
$primaryError = $null
$cleanupError = $null
try {
    $installStarted = $true
    $installFlags = if ($Distribution) { @("/S", "/D=$installRoot") } else { @("/S", "/NS", "/D=$installRoot") }
    Invoke-CheckedProcess $resolvedInstaller $installFlags

    $mainBinary = Join-Path $installRoot "loupist.exe"
    if ($Distribution) {
        $overlay = Get-Content -LiteralPath "$env:RUNNER_TEMP/windows-release.json" -Raw | ConvertFrom-Json
        $binaryText = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($mainBinary))
        foreach ($value in (@($overlay.plugins.updater.pubkey) + $overlay.plugins.updater.endpoints)) {
            if (-not $value -or -not $binaryText.Contains($value)) {
                throw "Installed loupist.exe is missing the configured updater key or endpoint."
            }
        }
        if (-not (Test-Path -LiteralPath $startLink -PathType Leaf)) {
            throw "Start menu shortcut missing after install."
        }
        $folder = (New-Object -ComObject Shell.Application).Namespace($startMenu)
        $shortcut = $folder.ParseName("$productName.lnk")
        if ($shortcut.ExtendedProperty("System.AppUserModel.ID") -ne $bundleIdentifier -or
            $shortcut.ExtendedProperty("System.Link.TargetParsingPath") -ne $mainBinary) {
            throw "Start menu shortcut has the wrong app ID or installed target."
        }
        Write-Host "Verified Start menu target and notifications app ID $bundleIdentifier."
    }
    $runtimeDir = Join-Path $installRoot "pi-runtime"
    $piBinary = Join-Path $runtimeDir "loupist-pi.exe"
    $openbbRuntime = Join-Path $runtimeDir "openbb"
    $openbbBinary = Join-Path $openbbRuntime "loupist-openbb.exe"
    $agentDir = Join-Path $installRoot "loupist-agent"
    $pythonRuntime = Join-Path $installRoot "python-runtime"
    $pythonWorker = Join-Path $pythonRuntime "loupist-python-worker.exe"
    $ripgrep = Join-Path $runtimeDir "workspace-tools\rg.exe"
    $embedAssets = Join-Path $installRoot "embed_assets"
    $uninstaller = Join-Path $installRoot "uninstall.exe"

    $retiredCore = Join-Path $installRoot "loupist-core.exe"
    if (Test-Path -LiteralPath $retiredCore) {
        throw "Installed package contains the retired core sidecar."
    }

    $requiredFiles = @(
        $mainBinary,
        $piBinary,
        $openbbBinary,
        $pythonWorker,
        $ripgrep,
        (Join-Path $embedAssets "config.json"),
        (Join-Path $embedAssets "model.safetensors"),
        (Join-Path $embedAssets "tokenizer.json"),
        (Join-Path $runtimeDir "package.json"),
        (Join-Path $runtimeDir ".pi-version"),
        (Join-Path $runtimeDir ".pi-archive.sha256"),
        (Join-Path $runtimeDir ".pi-executable.sha256"),
        (Join-Path $openbbRuntime "_internal\loupist_openbb\runtime-manifest.json"),
        (Join-Path $openbbRuntime "runtime-manifest.json"),
        (Join-Path $openbbRuntime "THIRD_PARTY_LICENSES\python-distributions.json"),
        (Join-Path $openbbRuntime "uv.lock"),
        (Join-Path $agentDir "SYSTEM.md"),
        (Join-Path $agentDir "loupist-extension.mjs"),
        (Join-Path $agentDir "tool-catalog.json"),
        (Join-Path $agentDir "broker-client.mjs"),
        (Join-Path $agentDir "workspace-tools.mjs"),
        (Join-Path $agentDir "workspace-resources.mjs"),
        (Join-Path $agentDir "pi-settings.mjs"),
        (Join-Path $agentDir "model-run-controls.mjs"),
        (Join-Path $agentDir "loupist-native-search.mjs"),
        (Join-Path $agentDir "native-search\common.mjs"),
        (Join-Path $agentDir "native-search\codex.mjs"),
        (Join-Path $agentDir "native-search\anthropic.mjs"),
        (Join-Path $agentDir "native-search\xai.mjs"),
        (Join-Path $agentDir "loupist-provider-extension.mjs"),
        (Join-Path $agentDir "skills\research\SKILL.md"),
        (Join-Path $agentDir "skills\world\SKILL.md"),
        (Join-Path $agentDir "skills\lens\SKILL.md"),
        (Join-Path $installRoot "LICENSE"),
        (Join-Path $installRoot "NOTICE"),
        (Join-Path $installRoot "THIRD_PARTY_NOTICES.md"),
        $uninstaller
    )
    foreach ($path in $requiredFiles) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or
            (Get-Item -LiteralPath $path).Length -eq 0) {
            throw "Installed package asset is missing or empty: $path"
        }
    }
    if (Test-Path -LiteralPath (Join-Path $runtimeDir "openbb-runtime")) {
        throw "Installed package contains the obsolete OpenBB runtime path."
    }

    $installedTree = @(
        Get-Item -LiteralPath $installRoot -Force
        Get-ChildItem -LiteralPath $installRoot -Recurse -Force
    )
    $reparsePoints = @(
        $installedTree |
            Where-Object { ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 }
    )
    if ($reparsePoints.Count -ne 0) {
        throw "Installed package contains a reparse point."
    }
    $localBuildMetadata = @(
        Get-ChildItem -LiteralPath $runtimeDir -Filter "direct_url.json" -Recurse -File -Force |
            Where-Object { $_.Directory.Name.EndsWith(".dist-info", [StringComparison]::Ordinal) }
    )
    if ($localBuildMetadata.Count -ne 0) {
        throw "Installed runtime contains local build-path metadata."
    }

    $openbbNativeFiles = @(
        Get-ChildItem -LiteralPath $openbbRuntime -Recurse -File -Force |
            Where-Object { $_.Extension -in @(".exe", ".dll", ".pyd") } |
            ForEach-Object { $_.FullName }
    )
    if ($openbbNativeFiles.Count -eq 0) {
        throw "Installed OpenBB runtime contains no native Windows files."
    }
    $installedNativeBinaries = @($mainBinary, $piBinary, $pythonWorker, $ripgrep)
    $installedNativeBinaries += $openbbNativeFiles
    foreach ($binary in $installedNativeBinaries) {
        Assert-X64Pe $binary
    }
    if (-not $Qa) {
        Assert-WindowsGuiPe $mainBinary
    }
    $peChecker = Join-Path $scriptDir "check_windows_pe_imports.py"
    $ripgrepDir = Split-Path -Parent $ripgrep
    $openbbInternal = Join-Path $openbbRuntime "_internal"
    $peProcessContexts = @(
        @("--expected-machine", "amd64", "--search-dir", $installRoot, $mainBinary),
        @("--expected-machine", "amd64", "--search-dir", $runtimeDir, $piBinary),
        @("--expected-machine", "amd64", "--search-dir", $pythonRuntime, $pythonWorker),
        @("--expected-machine", "amd64", "--search-dir", $ripgrepDir, $ripgrep),
        @("--expected-machine", "amd64", "--scan-dir", $openbbRuntime, "--search-dir", $openbbRuntime, "--search-dir", $openbbInternal)
    )
    foreach ($contextArgs in $peProcessContexts) {
        Invoke-CheckedProcess $pythonBinary (@($peChecker) + $contextArgs) 120
    }
    $mainVersion = (Get-Item -LiteralPath $mainBinary).VersionInfo
    if ($mainVersion.ProductName -ne $productName -or
        $mainVersion.FileDescription -ne $productName -or
        $mainVersion.CompanyName -ne $publisher -or
        $mainVersion.ProductVersion -ne $ExpectedVersion) {
        throw "Installed app identity or version resources are invalid."
    }

    $uninstallIdentity = Get-ItemProperty -LiteralPath $uninstallRegistryPath
    if ($uninstallIdentity.DisplayName -ne $productName -or
        $uninstallIdentity.DisplayVersion -ne $ExpectedVersion -or
        $uninstallIdentity.Publisher -ne $publisher -or
        ([string]$uninstallIdentity.InstallLocation).Trim('"') -ne $installRoot) {
        throw "Installed app registration identity is invalid."
    }

    $resourceConfig = if ($Qa) { "tauri.package-smoke.conf.json" } else { "tauri.release.conf.json" }
    $resourceMap = (Get-Content -LiteralPath (Join-Path $appRoot "src-tauri\$resourceConfig") -Raw |
        ConvertFrom-Json).bundle.resources
    $agentEntries = @($resourceMap.PSObject.Properties | Where-Object { $_.Value -like "loupist-agent/*" })
    $installedAgentFiles = @(Get-ChildItem -LiteralPath $agentDir -Recurse -File -Force)
    if ($agentEntries.Count -eq 0 -or $agentEntries.Count -ne $installedAgentFiles.Count) {
        throw "Installed agent tree differs from the configured bundle."
    }
    foreach ($entry in $agentEntries) {
        Assert-SameFile (Join-Path "$appRoot\src-tauri" $entry.Name) (Join-Path $installRoot $entry.Value)
    }
    Assert-SameFile (Join-Path $repoRoot "LICENSE") (Join-Path $installRoot "LICENSE")
    Assert-SameFile (Join-Path $repoRoot "NOTICE") (Join-Path $installRoot "NOTICE")
    Assert-SameFile (Join-Path $appRoot "THIRD_PARTY_NOTICES.md") (Join-Path $installRoot "THIRD_PARTY_NOTICES.md")

    $piVersion = "1.5.2"
    if ((Get-Content -LiteralPath (Join-Path $runtimeDir ".pi-version") -Raw).Trim() -ne $piVersion -or
        (Get-Content -LiteralPath (Join-Path $runtimeDir "package.json") -Raw | ConvertFrom-Json).version -ne $piVersion) {
        throw "Installed Pi runtime identity is invalid."
    }
    $piSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $piBinary).Hash.ToLowerInvariant()
    if ($piSha256 -ne (Get-Content -LiteralPath (Join-Path $runtimeDir ".pi-executable.sha256") -Raw).Trim()) {
        throw "Installed Pi binary differs from its pinned digest."
    }

    Invoke-CheckedProcess $pythonBinary @(
        (Join-Path $scriptDir "check-sidecars.py"),
        "--pi", $piBinary,
        "--pi-version", $piVersion,
        "--pi-runtime", $runtimeDir,
        "--provider-extension", (Join-Path $agentDir "loupist-provider-extension.mjs"),
        "--openbb", $openbbBinary,
        "--openbb-runtime", $openbbRuntime
    ) 300

    Invoke-CheckedProcess $pythonBinary @(
        (Join-Path $scriptDir "stage_python_runtime.py"),
        "--runtime", $pythonRuntime,
        "--smoke"
    ) 300
    Invoke-CheckedProcess $pythonBinary @(
        (Join-Path $scriptDir "stage_workspace_tools.py"),
        "--runtime", $runtimeDir,
        "--target", "x86_64-pc-windows-msvc",
        "--verify"
    )
    Invoke-CheckedProcess $pythonBinary @(
        (Join-Path $scriptDir "stage-embed-assets.py"),
        "--destination", $embedAssets,
        "--verify"
    )

    if ($Qa) {
        $homeDirectory = [Environment]::GetFolderPath("UserProfile")
        $qaProfile = Join-Path $homeDirectory ".loupist\profiles\$($qaConfig.identifier)"
        Test-InstalledRestart $mainBinary $productName $qaProfile $pythonBinary -WorkspaceQa
    }
    if ($Distribution) {
        $homeDirectory = [Environment]::GetFolderPath("UserProfile")
        $productionProfile = Join-Path $homeDirectory ".loupist"
        Test-InstalledRestart $mainBinary $productName $productionProfile $pythonBinary
        Invoke-CheckedProcess $mainBinary @("--check-bundled-helpers") 420
        if (Test-Path -LiteralPath $productionProfile) {
            throw "Headless distribution preflight wrote to the production app profile."
        }
    }

    if ($RequireDistributionSigning) {
        $signedBinaries = @($mainBinary, $piBinary, $pythonWorker, $ripgrep, $uninstaller)
        $signedBinaries += $openbbNativeFiles
        foreach ($binary in $signedBinaries) {
            Assert-Authenticode $binary
        }
    }
} catch {
    $primaryError = $_
} finally {
    try {
        $uninstaller = Join-Path $installRoot "uninstall.exe"
        if ($installStarted -and (Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
            Invoke-CheckedProcess $uninstaller @("/S", "/NS") 300
        }
        if (Test-Path -LiteralPath $productRegistryPath) {
            $productRegistryKey = Get-Item -LiteralPath $productRegistryPath
            $savedInstallRoot = [string]$productRegistryKey.GetValue("")
            if ($savedInstallRoot.Trim('"') -eq $installRoot) {
                Remove-Item -LiteralPath $productRegistryPath -Recurse -Force
            }
        }
        if (-not $publisherRegistryExisted -and (Test-Path -LiteralPath $publisherRegistryPath)) {
            $publisherRegistryKey = Get-Item -LiteralPath $publisherRegistryPath
            if ($publisherRegistryKey.SubKeyCount -eq 0 -and $publisherRegistryKey.ValueCount -eq 0) {
                Remove-Item -LiteralPath $publisherRegistryPath -Force
            }
        }
        if ($installStarted) {
            Wait-ForIsolatedInstallationCleanup `
                $installRoot `
                $uninstallRegistryPath `
                $productRegistryPath
            if ($Distribution -and ((Test-Path -LiteralPath $startLink) -or (Test-Path -LiteralPath $desktopLink))) {
                throw "An installed shortcut remained after uninstall."
            }
        }
    } catch {
        $cleanupError = $_
    }
}

if ($null -ne $primaryError) {
    if ($null -ne $cleanupError) {
        Write-Warning "Package cleanup also failed: $($cleanupError.Exception.Message)"
    }
    throw $primaryError
}
if ($null -ne $cleanupError) {
    throw $cleanupError
}

Write-Host "Loupist final Windows NSIS package contents passed."
