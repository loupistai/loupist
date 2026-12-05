# Loaded by the hosted Windows diagnostic to reuse its Explorer observers.
if (-not $ProbeShellSelection -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Launch the Shell probe through the isolated hosted Windows diagnostic.'
}
if ($env:LOUPIST_READY_VIEW_PROBE) {
    . (Join-Path $PSScriptRoot 'probe-windows-ready-view.ps1')
    return
}
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;

public static class ShellSelectionProbe
{
    [DllImport("ole32.dll")]
    private static extern int CoInitializeEx(IntPtr reserved, uint flags);
    [DllImport("ole32.dll")]
    private static extern void CoUninitialize();
    [DllImport("ole32.dll")]
    private static extern void CoTaskMemFree(IntPtr pidl);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SHParseDisplayName(string path, IntPtr binding, out IntPtr pidl, uint mask, IntPtr attrs);
    [DllImport("shell32.dll", ExactSpelling = true)]
    private static extern IntPtr ILFindLastID(IntPtr pidl);
    [DllImport("shell32.dll", ExactSpelling = true)]
    private static extern int SHOpenFolderAndSelectItems(IntPtr pidl, uint count, [In] IntPtr[] items, uint flags);

    public static string[] Select(string file, bool parentAndChild)
    {
        const int changedMode = unchecked((int)0x80010106);
        const int missingPidl = unchecked((int)0x8000FFFF);
        int init = CoInitializeEx(IntPtr.Zero, 0x2 | 0x4); // STA | Disable OLE1 DDE
        if (init < 0 && init != changedMode) return Result("initialize-com", init);
        IntPtr item = IntPtr.Zero;
        IntPtr parent = IntPtr.Zero;
        try
        {
            int parse = SHParseDisplayName(file, IntPtr.Zero, out item, 0, IntPtr.Zero);
            if (parse < 0 || item == IntPtr.Zero) return Result("parse-item", parse < 0 ? parse : missingPidl);
            if (!parentAndChild)
                return Result("select", SHOpenFolderAndSelectItems(item, 0, null, 0));

            parse = SHParseDisplayName(Path.GetDirectoryName(file), IntPtr.Zero, out parent, 0, IntPtr.Zero);
            if (parse < 0 || parent == IntPtr.Zero) return Result("parse-parent", parse < 0 ? parse : missingPidl);
            IntPtr child = ILFindLastID(item); // Borrowed relative last ID, kept alive by item.
            if (child == IntPtr.Zero) return Result("find-relative-child", missingPidl);
            return Result("select", SHOpenFolderAndSelectItems(parent, 1, new[] { child }, 0));
        }
        finally
        {
            CoTaskMemFree(parent);
            CoTaskMemFree(item);
            if (init >= 0) CoUninitialize();
        }
    }

    private static string[] Result(string phase, int hr)
    {
        return new[] { phase, "0x" + unchecked((uint)hr).ToString("X8") };
    }
}
'@

function Invoke-ShellSelectionVariant([string]$Method, [string]$File, $FixtureView) {
    if ($Method -eq 'shellViewSelectItem') {
        Select-ExplorerFixture $FixtureView
        return [ordered]@{ phase = 'select'; dispatch = 'returned' }
    }
    $result = [ShellSelectionProbe]::Select($File, ($Method -eq 'parentPidlOneChild'))
    return [ordered]@{ phase = $result[0]; hresult = $result[1] }
}

$evidence = [ordered]@{
    session = (Get-Process -Id $PID).SessionId
    userInteractive = [Environment]::UserInteractive
    windowsVersion = [Environment]::OSVersion.Version.ToString()
    architecture = $env:PROCESSOR_ARCHITECTURE
    methods = [ordered]@{}
    calibration = [ordered]@{ ready = $false; status = 'not-run' }
}

$scratch = Join-Path $env:RUNNER_TEMP ('shell-probe-' + [guid]::NewGuid().ToString('N'))
$shell = New-Object -ComObject Shell.Application
try {
    foreach ($method in @('parentPidlOneChild', 'filePidlZeroChildren', 'shellViewSelectItem')) {
        $receipt = [ordered]@{
            first = 'not-run'; firstCall = $null; initialViewReady = $null
            repeat = 'not-run'; repeatCall = $null; warmViewReady = $false; error = $null
        }
        $evidence.methods[$method] = $receipt
        try {
            $folder = Join-Path $scratch ("파일 선택 QA " + $method)
            $null = New-Item -ItemType Directory -Path $folder -Force
            $first = Join-Path $folder '처음 선택 QA.txt'
            $repeat = Join-Path $folder '다시 선택 QA.txt'
            [IO.File]::WriteAllText($first, 'Synthetic initial target')
            [IO.File]::WriteAllText($repeat, 'Synthetic repeat target')

            $firstView = $null
            if ($method -eq 'shellViewSelectItem') {
                $shell.Open($folder)
                $firstView = Find-ExplorerFixtureView $first
                $receipt.initialViewReady = [bool]$firstView
                if (-not $firstView) { $receipt.first = 'unobserved-fixture-view'; continue }
            }
            $receipt.firstCall = Invoke-ShellSelectionVariant $method $first $firstView
            $receipt.first = Measure-ExplorerSelection $first ($method + 'FirstObservation')

            $warmView = Find-ExplorerFixtureView $repeat
            $receipt.warmViewReady = [bool]$warmView
            if (-not $warmView) { $receipt.repeat = 'unobserved-fixture-view'; continue }
            # A different exact file in the same folder prevents credit for a stale selection.
            $receipt.repeatCall = Invoke-ShellSelectionVariant $method $repeat $warmView
            $receipt.repeat = Measure-ExplorerSelection $repeat ($method + 'RepeatObservation')
        } catch {
            $receipt.error = $_.Exception.GetType().Name
        }
    }

    $calibrationFolder = Join-Path $scratch '별도 관찰 확인 QA'
    $null = New-Item -ItemType Directory -Path $calibrationFolder -Force
    $known = Join-Path $calibrationFolder '관찰 확인 QA.txt'
    [IO.File]::WriteAllText($known, 'Synthetic calibration target')
    $shell.Open($calibrationFolder)
    $calibrationView = Find-ExplorerFixtureView $known
    $evidence.calibration.ready = [bool]$calibrationView
    if ($calibrationView) {
        Select-ExplorerFixture $calibrationView
        $evidence.calibration.status = Measure-ExplorerSelection $known 'calibrationObservation' $calibrationView.Handle
    } else {
        $evidence.calibration.status = 'unobserved-fixture-view'
    }
} catch {
    $evidence.calibration['error'] = $_.Exception.GetType().Name
} finally {
    $result = $evidence | ConvertTo-Json -Depth 6
    $result | Set-Content -LiteralPath (Join-Path $EvidenceDirectory 'windows-shell-selection.json') -Encoding UTF8
    Write-Output $result
}
