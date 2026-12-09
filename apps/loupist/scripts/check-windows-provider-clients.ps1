param([Parameter(Mandatory)][string] $LibraryTest)
if ($env:GITHUB_ACTIONS -ne "true" -or $env:RUNNER_OS -ne "Windows") {
    throw "Requires a disposable Windows Actions runner."
}
foreach ($name in @("claude", "agy")) {
    $ErrorActionPreference = "Stop"

    $binary = Join-Path $env:RUNNER_TEMP "$name.exe"
    if ($name -eq "claude") {
      $url = "https://downloads.claude.ai/claude-code-releases/2.1.332/win32-x64/claude.exe"
      $algorithm = "SHA256"
      $digest = "e6652f9170a07df45f1db3e0520f1df0f7b385181ff74f70f49398a67b5fd320"
    } else {
      $url = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.27-6126849739325440/windows-x64/cli_windows_x64.exe"
      $algorithm = "SHA512"
      $digest = "de9b1eb9e7d32996152a3432ad3a6eadce4ca29ee60356e002a6d16849ffc15976bc8b3455d2289b2b661ec31c35e7ad7efb8cd58ecd495df73499493cdd0b39"
    }
    curl.exe --fail --location --retry 2 --max-time 240 --output $binary $url
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if ((Get-FileHash -Algorithm $algorithm $binary).Hash -ne $digest) { throw "Vendor file digest mismatch" }
    $signature = Get-AuthenticodeSignature $binary
    Write-Host "$name $algorithm $digest / Authenticode $($signature.Status)"
    python apps/loupist/scripts/check-sidecars.py --official-runtime-controls $name $binary
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $env:LOUPIST_ISOLATED_CLIENT_FIXTURE = "1"
    $env:LOUPIST_TEST_OFFICIAL_BINARY = $binary
    $env:LOUPIST_TEST_OFFICIAL_CLIENT = $name
    & $LibraryTest --ignored --exact commands::provider_runtimes::isolated_test::official_client_answers_the_app_control_channel
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
