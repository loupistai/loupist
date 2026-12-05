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
      $url = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-4542227695927296/windows-x64/cli_windows_x64.exe"
      $algorithm = "SHA512"
      $digest = "e1fed5a7e87a1235822a3714f898481bffa0597be98fa72bc6b1fce7e31930daf1b0d47c1d6ba949202d8853862551b3c9ab382d7c935a7af0e1d0bbc646f2e5"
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
