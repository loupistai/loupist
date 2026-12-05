param(
    [Parameter(Mandatory = $true)][string]$Installer,
    [Parameter(Mandatory = $true)][string]$InstallerSha256,
    [Parameter(Mandatory = $true)][string]$EvidenceDirectory,
    [switch]$RevealByKeyboard
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    [Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    throw 'An isolated GitHub-hosted Windows runner is required.'
}

$evidence = [ordered]@{
    source = $env:SOURCE_COMMIT
    sourceRun = $env:SOURCE_RUN
    installerSha256 = $InstallerSha256
    install = 'not-run'
    session = (Get-Process -Id $PID).SessionId
    userInteractive = [Environment]::UserInteractive
    firstWindowMs = $null
    firstUsableMs = $null
    startupLogo = 'unobserved-by-UIA'
    clipboard = [ordered]@{
        ctrlVFixture = 'not-run'; ctrlV = 'not-run'; menuFixture = 'not-run'; menu = 'not-run'
    }
    explorer = 'not-run'
    explorerButton = [ordered]@{
        visibleCount = $null; multipleVisible = $null; readerVisibleCount = $null
        matchedBy = 'not-run'; activated = $false
    }
    revealTrace = [ordered]@{
        activation = if ($RevealByKeyboard) { 'keyboard-enter' } else { 'native-click' }
        appHwnd = $null; before = $null; immediatelyAfterClick = $null; last = $null
        focusedRevealBeforeEnter = $null; focusedRevealName = $null; enterSent = $false; immediatelyAfterEnter = $null
        nativeMouseEvents = 0; clickPointSource = $null; foregroundTransitions = @()
        explorerForegroundObserved = $false; targetExplorerForegroundObserved = $false
        renderedErrorBefore = $null; renderedErrorAfter = $null; renderedErrorObservationUnavailable = $false
    }
    explorerObservation = $null
    explorerControl = 'not-run'
    explorerControlObservation = $null
    explorerCalibration = 'not-run'
    explorerCalibrationInvoked = $false
    explorerCalibrationObservation = $null
    appearance = 'not-run'
    closeExitCode = $null
    restartNewProcess = $null
    blockedAt = $null
}

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class RevealInputProbe
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput
    {
        public int X, Y;
        public uint Data, Flags, Time;
        public UIntPtr ExtraInfo;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct Input { public uint Type; public MouseInput Mouse; }

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")]
    private static extern uint SendInput(uint count, [In] Input[] inputs, int size);

    public static uint Click(IntPtr app, int x, int y)
    {
        Point point = new Point { X = x, Y = y };
        // GA_ROOT associates the WebView child with only the installed app's top-level HWND.
        if (GetForegroundWindow() != app || GetAncestor(WindowFromPoint(point), 2) != app ||
            !SetCursorPos(x, y) || GetForegroundWindow() != app || GetAncestor(WindowFromPoint(point), 2) != app)
            return 0;
        return SendInput(2, new[] {
            new Input { Mouse = new MouseInput { Flags = 0x2 } },
            new Input { Mouse = new MouseInput { Flags = 0x4 } }
        }, Marshal.SizeOf(typeof(Input)));
    }
}
'@
$script:App = $null
$script:Onset = $null
$script:Step = 'installer verification'
$script:Descendants = [Windows.Automation.TreeScope]::Descendants
$script:Condition = [Windows.Automation.Condition]::TrueCondition

function Wait-Observation([scriptblock]$Probe, [int]$Seconds = 8) {
    $stop = [Diagnostics.Stopwatch]::StartNew()
    do {
        $value = & $Probe
        if ($value) { return $value }
        Start-Sleep -Milliseconds 100
    } while ($stop.Elapsed.TotalSeconds -lt $Seconds)
    return $null
}

function Find-Control([string[]]$Labels, [string]$Type, [switch]$Prefix, $Scope, [switch]$All) {
    if (-not $script:App -or $script:App.HasExited) { return }
    $script:App.Refresh()
    if ($script:App.MainWindowHandle -eq [IntPtr]::Zero) { return }
    if ($null -eq $evidence.firstWindowMs) {
        $evidence.firstWindowMs = $script:Onset.ElapsedMilliseconds
    }
    try {
        $root = $Scope
        if (-not $root) { $root = [Windows.Automation.AutomationElement]::FromHandle($script:App.MainWindowHandle) }
        foreach ($element in $root.FindAll($script:Descendants, $script:Condition)) {
            $current = $element.Current
            if ($current.IsOffscreen -or ($Type -and $current.ControlType.ProgrammaticName -ne "ControlType.$Type")) {
                continue
            }
            foreach ($label in $Labels) {
                if ($null -ne $current.Name -and ($current.Name -ceq $label -or
                    ($Prefix -and $current.Name.StartsWith($label, [StringComparison]::Ordinal)))) {
                    if (-not $All) { return $element }
                    $element
                    break
                }
            }
        }
    } catch [Windows.Automation.ElementNotAvailableException] {
        # WebView2 may replace a node between enumeration and inspection.
    }
}

function Require-Control([string[]]$Labels, [string]$Type, [int]$Seconds = 8, [switch]$Prefix) {
    $control = Wait-Observation { Find-Control $Labels $Type -Prefix:$Prefix } $Seconds
    if (-not $control) { throw "The expected app control was not observable." }
    return $control
}

function Activate-Control($Control) {
    $pattern = $null
    if ($Control.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
    } elseif ($Control.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        $pattern.Toggle()
    } elseif ($Control.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
        $pattern.Expand()
    } elseif ($Control.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        $pattern.Select()
    } else {
        throw "The app control exposes no supported UI Automation action."
    }
}

function Click-Control([string[]]$Labels, [string]$Type = 'Button') {
    Activate-Control (Require-Control $Labels $Type)
}

function Is-Pressed($Control) {
    $toggle = $null
    return $Control.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$toggle) -and
        $toggle.Current.ToggleState -eq [Windows.Automation.ToggleState]::On
}

function Open-Appearance {
    if (Find-Control @('Dark', '다크') 'Button') { return }
    $appearance = Find-Control @('Appearance', '화면') 'Button'
    if (-not $appearance) {
        Click-Control @('Settings', '설정')
        $appearance = Require-Control @('Appearance', '화면') 'Button'
    }
    Activate-Control $appearance
}

function Start-App([string]$Binary, [string]$Root) {
    $start = [Diagnostics.ProcessStartInfo]::new($Binary)
    $start.UseShellExecute = $false
    $start.WorkingDirectory = $Root
    $script:Onset = [Diagnostics.Stopwatch]::StartNew()
    $script:App = [Diagnostics.Process]::Start($start)
}

function New-SyntheticClipboardImage([Drawing.Color]$Color) {
    $form = [Windows.Forms.Form]::new()
    $form.ClientSize = [Drawing.Size]::new(172, 96)
    $form.StartPosition = 'CenterScreen'
    $form.TopMost = $true
    $form.Text = 'Synthetic UI diagnostic'
    $form.BackColor = $Color
    $label = [Windows.Forms.TextBox]::new()
    $label.ReadOnly = $true
    $label.SetBounds(20, 35, 130, 28)
    $label.Text = 'Clipboard fixture'
    $form.Controls.Add($label)

    $image = [Drawing.Bitmap]::new(172, 96)
    $graphics = [Drawing.Graphics]::FromImage($image)
    $fixture = 'synthetic-bitmap-no-screen'
    try {
        if ([Environment]::UserInteractive) {
            try {
                $form.Show()
                $form.Activate()
                $label.Focus() | Out-Null
                [Windows.Forms.Application]::DoEvents()
                Start-Sleep -Milliseconds 180
                [Windows.Forms.Application]::DoEvents()
                $focused = [Windows.Automation.AutomationElement]::FocusedElement
                if ($form.ContainsFocus -and $focused.Current.ProcessId -eq $PID) {
                    $graphics.CopyFromScreen($form.PointToScreen([Drawing.Point]::Empty),
                        [Drawing.Point]::Empty, $form.ClientSize)
                    if ($image.GetPixel(5, 5).ToArgb() -eq $Color.ToArgb() -and
                        $image.GetPixel(160, 88).ToArgb() -eq $Color.ToArgb()) {
                        $fixture = 'owned-window-screenshot'
                    }
                }
            } catch {
                # A hosted session may have accessible controls without pixels.
            }
        }
        if ($fixture -ne 'owned-window-screenshot') { $graphics.Clear($Color) }
        [Windows.Forms.Clipboard]::SetImage($image)
        if (-not [Windows.Forms.Clipboard]::ContainsImage()) { return 'clipboard-unavailable' }
        return $fixture
    } catch {
        return 'clipboard-unavailable'
    } finally {
        $form.Close()
        $graphics.Dispose()
        $image.Dispose()
        $form.Dispose()
    }
}

function Read-AttachmentCount {
    $script:App.Refresh()
    $root = [Windows.Automation.AutomationElement]::FromHandle($script:App.MainWindowHandle)
    foreach ($node in $root.FindAll($script:Descendants, $script:Condition)) {
        if ($node.Current.ControlType -eq [Windows.Automation.ControlType]::Group -and
            $node.Current.Name -match '^(?:첨부 )?(\d+)(?:개| attachments?)$') {
            return [int]$Matches[1]
        }
    }
    return 0
}

function Normalize-ShellPath([string]$Path) {
    if (-not $Path) { return }
    if ($Path.StartsWith('\\?\UNC\', [StringComparison]::OrdinalIgnoreCase)) {
        $Path = '\\' + $Path.Substring(8)
    } elseif ($Path.StartsWith('\\?\', [StringComparison]::Ordinal)) {
        $Path = $Path.Substring(4)
    }
    if ($Path -and [IO.Path]::IsPathRooted($Path)) {
        try { return [IO.Path]::GetFullPath($Path).TrimEnd([char]'\') } catch {}
    }
}

function Find-FileRevealControl([string]$FixtureContents, [string]$FixtureName) {
    $reveal = @('Show in File Explorer', '파일 탐색기에서 보기', 'Show in file manager', '파일 관리자에서 보기')
    $probe = $evidence.explorerButton
    $buttons = @(Find-Control $reveal 'Button' -All)
    $probe.visibleCount = $buttons.Count
    $probe.multipleVisible = $buttons.Count -gt 1
    $probe.readerVisibleCount = $null
    $probe.matchedBy = 'unobserved'
    $preview = Find-Control @($FixtureContents)
    if (-not $preview) { return }

    $readerLabels = @('Workspace files', '작업 폴더 파일', $FixtureName)
    $walker = [Windows.Automation.TreeWalker]::RawViewWalker
    try {
        $ancestor = $walker.GetParent($preview)
        while ($ancestor -and $ancestor.Current.ControlType -ne [Windows.Automation.ControlType]::Window) {
            if ($readerLabels -ccontains $ancestor.Current.Name) {
                $readerButtons = @(Find-Control $reveal 'Button' -Scope $ancestor -All)
                $probe.readerVisibleCount = $readerButtons.Count
                if ($readerButtons.Count -eq 1 -and $readerButtons[0].Current.IsEnabled) {
                    $probe.matchedBy = 'file-reader'
                    $script:FileReader = $ancestor
                    return $readerButtons[0]
                }
                return
            }
            $ancestor = $walker.GetParent($ancestor)
        }
        if ($buttons.Count -eq 1 -and $buttons[0].Current.IsEnabled) {
            $probe.matchedBy = 'only-visible-reveal'
            return $buttons[0]
        }
    } catch [Windows.Automation.ElementNotAvailableException] {
        # Reacquire the file reader and its controls on the next poll.
    }
}

function Get-RevealForeground {
    $window = [RevealInputProbe]::GetForegroundWindow()
    [uint32]$ownerId = 0
    if ($window -ne [IntPtr]::Zero) {
        $null = [RevealInputProbe]::GetWindowThreadProcessId($window, [ref]$ownerId)
    }
    $owner = if ($ownerId) { Get-Process -Id $ownerId -ErrorAction SilentlyContinue }
    return [ordered]@{ hwnd = $window.ToInt64(); processId = $ownerId; processName = $owner.ProcessName }
}

function Read-RenderedRevealError {
    if (-not $script:FileReader) { return }
    $hint = @('The last loaded preview is still available below.', '마지막으로 불러온 미리보기는 아래에서 볼 수 있습니다.')
    $retry = Find-Control @('Try again', '다시 시도') 'Button' -Scope $script:FileReader
    if (-not $retry) { return }
    try {
        $walker = [Windows.Automation.TreeWalker]::RawViewWalker
        $group = $walker.GetParent($retry)
        for ($depth = 0; $group -and $depth -lt 3; $depth++) {
            if ([Windows.Automation.Automation]::Compare($group, $script:FileReader)) { break }
            if (Find-Control $hint 'Text' -Scope $group) {
                $labels = @($group.FindAll($script:Descendants, $script:Condition) | ForEach-Object {
                    $node = $_.Current
                    if (-not $node.IsOffscreen -and $node.ControlType -eq [Windows.Automation.ControlType]::Text -and
                        $node.Name -and ($hint -cnotcontains $node.Name)) {
                        $node.Name
                    }
                } | Select-Object -Unique -First 3)
                $message = ($labels -join ' ') -replace '[\p{Cc}\p{Cf}]', ' '
                if ($message.Length -gt 240) { return $message.Substring(0, 240) }
                if ($message) { return $message }
                break
            }
            $group = $walker.GetParent($group)
        }
    } catch [Windows.Automation.ElementNotAvailableException] {
        # The alert may be inserted while UI Automation is enumerating this reader.
    }
    return 'Files reader retry displayed without a readable alert message'
}

function Get-FileRevealClickPoint($Control) {
    $point = [Windows.Point]::new(0, 0)
    if ($Control.TryGetClickablePoint([ref]$point)) {
        $evidence.revealTrace.clickPointSource = 'uia-clickable-point'
        return $point
    }
    $bounds = $Control.Current.BoundingRectangle
    if ($bounds.IsEmpty -or $bounds.Width -le 0 -or $bounds.Height -le 0) { return }
    $point = [Windows.Point]::new($bounds.Left + $bounds.Width / 2, $bounds.Top + $bounds.Height / 2)
    $hit = [Windows.Automation.AutomationElement]::FromPoint($point)
    $walker = [Windows.Automation.TreeWalker]::RawViewWalker
    for ($depth = 0; $hit -and $depth -lt 5; $depth++) {
        if ([Windows.Automation.Automation]::Compare($hit, $Control)) {
            $evidence.revealTrace.clickPointSource = 'uia-bounds-hit-verified'
            return $point
        }
        $hit = $walker.GetParent($hit)
    }
}

function Find-ExactShellFixture($View, [string]$Target) {
    foreach ($item in $View.Folder.Items()) {
        if ([StringComparer]::OrdinalIgnoreCase.Equals((Normalize-ShellPath $item.Path), $Target)) {
            return $item
        }
    }
}

function Read-ExplorerFixtureUia([long]$Handle, [string]$Name, $Counts) {
    $comparison = [StringComparer]::OrdinalIgnoreCase
    $stem = [IO.Path]::GetFileNameWithoutExtension($Name)
    $visiblePatterns = 0
    $selectable = 0
    $selected = 0
    try {
        $root = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]::new($Handle))
        $Counts.uiaWindows++
        foreach ($node in $root.FindAll($script:Descendants, $script:Condition)) {
            $current = $node.Current
            if (-not ($comparison.Equals($current.Name, $Name) -or $comparison.Equals($current.Name, $stem))) {
                continue
            }
            $Counts.uiaFixtureNodes++
            if ($current.IsOffscreen) { continue }
            $Counts.uiaVisibleFixtureNodes++
            $selection = $null
            if ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selection)) {
                $visiblePatterns++
                if ($current.IsEnabled) { $selectable++ }
                if ($selection.Current.IsSelected) { $selected++ }
            }
        }
        $Counts.uiaFixturePatternNodes += $visiblePatterns
        $Counts.uiaSelectableFixtureNodes += $selectable
        $Counts.uiaSelectedFixtureNodes += $selected
        if ($visiblePatterns -eq 1 -and $selectable -eq 1 -and $selected -eq 1) {
            $Counts.uiaExactSelectionWindows++
            return $true
        }
    } catch {
        # The view can be recreated during navigation. Let the next poll try again.
        $Counts.uiaUnavailableWindows++
    }
}

function Measure-ExplorerSelection(
    [string]$ExpectedFile, [string]$ObservationKey, [long]$OnlyHandle = 0,
    [Collections.Generic.HashSet[long]]$ObservedHandles, [Collections.Generic.HashSet[long]]$ExcludedHandles,
    [switch]$RequireBothWitnesses, [switch]$TraceReveal
) {
    $comparison = [StringComparer]::OrdinalIgnoreCase
    $target = Normalize-ShellPath $ExpectedFile
    if (-not $target) { throw 'The Explorer fixture is not an absolute Windows path.' }
    $parent = [IO.Path]::GetDirectoryName($target)
    $name = [IO.Path]::GetFileName($target)
    $counts = [ordered]@{
        windows = 0; targetDirectoryWindows = 0; selectedItems = 0
        matchingSelectedNames = 0; matchingSelectedPaths = 0; unavailableWindows = 0
        shellFixtureWindows = 0; shellFixtureUnavailableWindows = 0
        uiaWindows = 0; uiaUnavailableWindows = 0; uiaFixtureNodes = 0; uiaVisibleFixtureNodes = 0; uiaFixturePatternNodes = 0
        uiaSelectableFixtureNodes = 0; uiaSelectedFixtureNodes = 0; uiaExactSelectionWindows = 0
        bothWitnessesWindows = 0
    }
    $evidence[$ObservationKey] = $counts
    try {
        $shell = New-Object -ComObject Shell.Application
        Start-Sleep -Milliseconds 600
        $status = Wait-Observation {
            if ($TraceReveal) {
                $foreground = Get-RevealForeground
                $trace = $evidence.revealTrace
                if ($trace.foregroundTransitions.Count -lt 8 -and
                    ($null -eq $trace.last -or $trace.last.hwnd -ne $foreground.hwnd)) {
                    $trace.foregroundTransitions += $foreground
                }
                $trace.last = $foreground
                try {
                    $rendered = Read-RenderedRevealError
                    if ($rendered -and $rendered -cne $trace.renderedErrorBefore) { $trace.renderedErrorAfter = $rendered }
                } catch {
                    $trace.renderedErrorObservationUnavailable = $true
                }
            }
            foreach ($key in @($counts.Keys)) { $counts[$key] = 0 }
            foreach ($window in $shell.Windows()) {
                try {
                    if (-not $comparison.Equals([IO.Path]::GetFileName($window.FullName), 'explorer.exe')) { continue }
                    $handle = [long]$window.HWND
                    if ($OnlyHandle -and $handle -ne $OnlyHandle) { continue }
                    if ($null -ne $ExcludedHandles -and $ExcludedHandles.Contains($handle)) { continue }
                    if ($null -ne $ObservedHandles -and $handle) { $null = $ObservedHandles.Add($handle) }
                    $counts.windows++
                    $isForeground = $TraceReveal -and $handle -ne 0 -and $handle -eq $foreground.hwnd
                    if ($isForeground) { $trace.explorerForegroundObserved = $true }
                    $view = $window.Document
                    if (-not $comparison.Equals((Normalize-ShellPath $view.Folder.Self.Path), $parent)) { continue }
                    $counts.targetDirectoryWindows++
                    if ($isForeground) { $trace.targetExplorerForegroundObserved = $true }
                    $uiaSelected = Read-ExplorerFixtureUia $handle $name $counts
                    try {
                        if (Find-ExactShellFixture $view $target) { $counts.shellFixtureWindows++ }
                    } catch {
                        $counts.shellFixtureUnavailableWindows++
                    }
                    $shellSelected = $false
                    foreach ($entry in $view.SelectedItems()) {
                        $counts.selectedItems++
                        $selectedPath = Normalize-ShellPath $entry.Path
                        if ($selectedPath -and $comparison.Equals([IO.Path]::GetFileName($selectedPath), $name)) {
                            $counts.matchingSelectedNames++
                        }
                        if ($comparison.Equals($selectedPath, $target)) {
                            $counts.matchingSelectedPaths++
                            $shellSelected = $true
                        }
                    }
                    if ($shellSelected -and $uiaSelected) { $counts.bothWitnessesWindows++ }
                } catch {
                    # A shell window can become unavailable as it opens, navigates or closes.
                    $counts.unavailableWindows++
                }
            }
            $confirmed = if ($RequireBothWitnesses) { $counts.bothWitnessesWindows } else {
                $counts.matchingSelectedPaths -or $counts.uiaExactSelectionWindows
            }
            if ($confirmed) { return 'selected-exact-file' }
        } 12
        if ($status) { return $status }
    } catch {
        return 'unobserved-shell-automation-unavailable'
    }
    if (@(Get-Process explorer -ErrorAction SilentlyContinue | Where-Object SessionId -eq $script:App.SessionId).Count -eq 0) {
        return 'unobserved-no-interactive-explorer'
    }
    if (-not $counts.windows) {
        if ($null -ne $ExcludedHandles) { return 'unobserved-no-separate-explorer-window' }
        return 'unobserved-no-explorer-window'
    }
    if ($counts.unavailableWindows -ge $counts.windows) { return 'unobserved-explorer-windows-unavailable' }
    if ($RequireBothWitnesses -and ($counts.matchingSelectedPaths -or $counts.uiaExactSelectionWindows)) {
        return 'unobserved-selection-witness-agreement'
    }
    return 'fail-expected-selection-not-observed'
}

function Invoke-ExplorerObserverCalibration([string]$ExpectedFile, [Collections.Generic.HashSet[long]]$AppHandles) {
    $target = Normalize-ShellPath $ExpectedFile
    $parent = [IO.Path]::GetDirectoryName($target)
    $comparison = [StringComparer]::OrdinalIgnoreCase
    $shell = New-Object -ComObject Shell.Application
    $fixtureView = Wait-Observation {
        foreach ($window in $shell.Windows()) {
            try {
                if (-not $comparison.Equals([IO.Path]::GetFileName($window.FullName), 'explorer.exe')) { continue }
                $handle = [long]$window.HWND
                if (-not $handle -or $AppHandles.Contains($handle)) { continue }
                $view = $window.Document
                if (-not $comparison.Equals((Normalize-ShellPath $view.Folder.Self.Path), $parent)) { continue }
                $item = Find-ExactShellFixture $view $target
                if ($item) { return [pscustomobject]@{ View = $view; Item = $item; Handle = $handle } }
            } catch {
                # Explorer can replace a shell view during navigation.
            }
        }
    }
    if (-not $fixtureView) { return 'unobserved-separate-calibration-view' }
    # SVSI_SELECT | SVSI_ENSUREVISIBLE. This is the only selection mutation in the probe.
    $fixtureView.View.SelectItem($fixtureView.Item, (0x1 -bor 0x8)) | Out-Null
    $evidence.explorerCalibrationInvoked = $true
    return Measure-ExplorerSelection $ExpectedFile 'explorerCalibrationObservation' $fixtureView.Handle
}

try {
    if ($InstallerSha256 -cnotmatch '^[0-9a-f]{64}$' -or
        (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash.ToLowerInvariant() -cne $InstallerSha256) {
        throw 'Installer changed after archive verification.'
    }
    $profile = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.loupist'
    if ((Test-Path -LiteralPath $profile) -or
        (Test-Path -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Loupist') -or
        (Test-Path -LiteralPath 'HKCU:\Software\Loupist\Loupist')) {
        throw 'Expected an empty disposable user profile and no existing product installation.'
    }
    $installRoot = Join-Path $env:RUNNER_TEMP ('loupist-ui-' + [guid]::NewGuid().ToString('N'))
    if ($installRoot -match '\s') { throw 'NSIS fixture destination must lack whitespace.' }
    $setup = Start-Process -FilePath $Installer -ArgumentList @('/S', '/NS', "/D=$installRoot") -PassThru
    if (-not $setup.WaitForExit(180000) -or $setup.ExitCode -ne 0) { throw 'The sealed installer failed.' }
    $binary = Join-Path $installRoot 'loupist.exe'
    if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) { throw 'The installed binary is missing.' }
    $evidence.install = 'pass'

    $script:Step = 'first usable control'
    Start-App $binary $installRoot
    $notice = Wait-Observation {
        $checkBox = Find-Control @('I understand', '이해했습니다') 'CheckBox'
        if ($checkBox -and $checkBox.Current.IsEnabled) { return $checkBox }
    } 45
    if (-not $notice) { throw 'No enabled onboarding control was observable in the hosted session.' }
    $evidence.firstUsableMs = $script:Onset.ElapsedMilliseconds

    $script:Step = 'guest onboarding'
    Activate-Control $notice
    Click-Control @('Get started', '시작하기', '시작')
    Click-Control @('Look around first', '먼저 둘러보기')
    Click-Control @('Continue', '계속')
    $name = 'Windows Diagnostic Workspace'
    $nameBox = Require-Control @('Name', '이름') 'Edit'
    $value = $null
    if (-not $nameBox.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$value)) {
        throw 'The fixture name field is not writable.'
    }
    $value.SetValue($name)
    Click-Control @('Create Loupist', 'Loupist 만들기')
    $addLabels = @('Add to this message', '메시지에 추가')
    $null = Require-Control $addLabels 'Button' 30

    $script:Step = 'native Ctrl+V'
    try {
        $originalCount = Read-AttachmentCount
        $evidence.clipboard.ctrlVFixture = New-SyntheticClipboardImage ([Drawing.Color]::SteelBlue)
        if ($evidence.clipboard.ctrlVFixture -eq 'clipboard-unavailable') {
            $evidence.clipboard.ctrlV = 'unobserved-clipboard-unavailable'
        } else {
            $edit = Wait-Observation { Find-Control @('Message Loupist', 'Loupist에게 메시지') 'Edit' }
            if (-not $edit) {
                $evidence.clipboard.ctrlV = 'unobserved-composer-control'
            } else {
                $keyboard = New-Object -ComObject WScript.Shell
                $focused = Wait-Observation {
                    if (-not $keyboard.AppActivate($script:App.Id)) { return }
                    $edit.SetFocus()
                    return [Windows.Automation.Automation]::Compare([Windows.Automation.AutomationElement]::FocusedElement, $edit)
                }
                if ($focused) {
                    [Windows.Forms.SendKeys]::SendWait('^v')
                    $pasted = Wait-Observation { (Read-AttachmentCount) -eq ($originalCount + 1) }
                    $evidence.clipboard.ctrlV = if ($pasted) { 'one-image-attached' } else { 'fail-no-added-image' }
                } else {
                    $evidence.clipboard.ctrlV = 'unobserved-no-focused-input'
                }
            }
        }
    } catch {
        $evidence.clipboard.ctrlV = 'unobserved-native-input-error'
    }

    $script:Step = 'attachment-menu paste'
    try {
        $evidence.clipboard.menuFixture = New-SyntheticClipboardImage ([Drawing.Color]::DarkOrange)
        if ($evidence.clipboard.menuFixture -eq 'clipboard-unavailable') {
            $evidence.clipboard.menu = 'unobserved-clipboard-unavailable'
        } else {
            $before = Read-AttachmentCount
            Click-Control $addLabels
            Click-Control @('Paste image', '이미지 붙여넣기') 'MenuItem'
            $menuOutcome = Wait-Observation {
                if ((Read-AttachmentCount) -eq ($before + 1)) { return 'one-image-attached' }
                if (Find-Control @('The clipboard was not read', 'Clipboard was not read', '클립보드를 읽지 않았습니다') -Prefix) {
                    return 'fail-keyboard-fallback'
                }
            }
            $evidence.clipboard.menu = if ($menuOutcome) { $menuOutcome } else { 'fail-no-added-image-or-fallback' }
        }
    } catch {
        $evidence.clipboard.menu = 'unobserved-menu-or-clipboard-control'
    }

    $appRevealHandles = [Collections.Generic.HashSet[long]]::new()
    $script:Step = 'locate the disposable workspace'
    try {
        $query = @'
import json, pathlib, sqlite3, sys
with sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri() + "?mode=ro", uri=True) as db:
    paths = db.execute("SELECT workspace_root FROM loupist_profiles WHERE json_extract(data_json, '$.name') = ?", (sys.argv[2],)).fetchall()
if len(paths) != 1 or not paths[0][0]:
    raise SystemExit("Expected one synthetic workspace")
print(json.dumps({"workspace": paths[0][0]}, ensure_ascii=True))
'@
        # Windows PowerShell strips embedded quotes in native -c arguments.
        $workspaceJson = $query | & python.exe - (Join-Path $profile 'catalog.sqlite3') $name
        if ($LASTEXITCODE -ne 0 -or -not $workspaceJson) {
            throw 'The disposable workspace cannot be located.'
        }
        $workspace = (ConvertFrom-Json -InputObject $workspaceJson).workspace
        # Explorer reports DOS paths even when SQLite returns a verbatim path.
        if ($workspace.StartsWith('\\?\')) { $workspace = $workspace.Substring(4) }
        if (-not (Test-Path -LiteralPath $workspace -PathType Container)) {
            throw 'The disposable workspace does not exist.'
        }
        $script:Step = 'write the Korean/spaced fixture'
        $fixtureName = '저장 재열기 QA.txt'
        $fixtureFile = Join-Path $workspace $fixtureName
        $fixtureContents = 'Windows installed UI synthetic file'
        [IO.File]::WriteAllText($fixtureFile, $fixtureContents, [Text.UTF8Encoding]::new($false))

        $script:Step = 'open the files panel'
        $addTabLabels = @('Add a tab', '탭 추가')
        if (-not (Find-Control $addTabLabels)) {
            Click-Control @('Split left and right', '좌우 분할')
        }
        $script:Step = 'open the workspace folder tab'
        Activate-Control (Require-Control $addTabLabels)
        Click-Control @('Workspace folder', 'Browse folder', '작업 폴더 탐색') 'MenuItem'

        $script:Step = 'open the Korean/spaced file entry'
        Activate-Control (Require-Control @($fixtureName) 'Button' -Prefix)
        $script:Step = 'observe Korean/spaced file contents'
        $null = Require-Control @($fixtureContents)
        $script:Step = 'find the file reader Reveal control'
        $reveal = Wait-Observation { Find-FileRevealControl $fixtureContents $fixtureName }
        if (-not $reveal -or $evidence.explorerButton.matchedBy -cne 'file-reader') {
            throw 'Could not identify an unambiguous Reveal button in the Files reader.'
        }
        $script:Step = 'confirm foreground Files reader before activation'
        $script:App.Refresh()
        $appWindow = $script:App.MainWindowHandle
        $evidence.revealTrace.appHwnd = $appWindow.ToInt64()
        $keyboard = New-Object -ComObject WScript.Shell
        $foreground = Wait-Observation {
            if ([RevealInputProbe]::GetForegroundWindow() -ne $appWindow) { $null = $keyboard.AppActivate($script:App.Id) }
            $snapshot = Get-RevealForeground
            $evidence.revealTrace.before = $snapshot
            return ($snapshot.hwnd -eq $appWindow.ToInt64() -and $snapshot.processId -eq $script:App.Id)
        }
        if (-not $foreground) { throw 'The installed app window did not become the foreground input owner.' }
        try {
            $evidence.revealTrace.renderedErrorBefore = Read-RenderedRevealError
        } catch {
            $evidence.revealTrace.renderedErrorObservationUnavailable = $true
        }
        if ($RevealByKeyboard) {
            $script:Step = 'confirm keyboard focus on the Files Reveal button'
            if (-not $reveal.Current.IsKeyboardFocusable) { throw 'The Files Reveal button was not keyboard focusable.' }
            $reveal.SetFocus()
            $focused = Wait-Observation {
                $snapshot = Get-RevealForeground
                $evidence.revealTrace.before = $snapshot
                $currentFocus = [Windows.Automation.AutomationElement]::FocusedElement
                $sameControl = $currentFocus -and [Windows.Automation.Automation]::Compare($currentFocus, $reveal)
                $evidence.revealTrace.focusedRevealBeforeEnter = $sameControl
                return ($sameControl -and $snapshot.hwnd -eq $appWindow.ToInt64() -and $snapshot.processId -eq $script:App.Id)
            }
            $currentFocus = [Windows.Automation.AutomationElement]::FocusedElement
            if (-not $focused -or [RevealInputProbe]::GetForegroundWindow() -ne $appWindow -or
                -not $currentFocus -or -not [Windows.Automation.Automation]::Compare($currentFocus, $reveal)) {
                $evidence.revealTrace.focusedRevealBeforeEnter = $false
                throw 'The foreground app did not retain keyboard focus on its Files Reveal button.'
            }
            $evidence.revealTrace.focusedRevealName = $reveal.Current.Name
            $script:Step = 'file reveal'
            [Windows.Forms.SendKeys]::SendWait('{ENTER}')
            $evidence.revealTrace.enterSent = $true
            $evidence.revealTrace.immediatelyAfterEnter = Get-RevealForeground
        } else {
            $point = Get-FileRevealClickPoint $reveal
            if ($null -eq $point) { throw 'The Files Reveal button had no clickable point.' }
            $script:Step = 'file reveal'
            $sent = [RevealInputProbe]::Click($appWindow, [int]$point.X, [int]$point.Y)
            $evidence.revealTrace.nativeMouseEvents = $sent
            $evidence.revealTrace.immediatelyAfterClick = Get-RevealForeground
            if ($sent -ne 2) { throw 'The native mouse click did not reach the foreground Files reader.' }
        }
        $evidence.explorerButton.activated = $true
        $evidence.explorer = Measure-ExplorerSelection $fixtureFile 'explorerObservation' `
            -ObservedHandles $appRevealHandles -RequireBothWitnesses -TraceReveal
    } catch {
        $evidence.explorer = "unobserved ($script:Step)"
    }
    if ($script:Step -eq 'file reveal') {
        try {
            $explorer = Join-Path ([Environment]::GetFolderPath('Windows')) 'explorer.exe'
            Start-Process -FilePath $explorer -ArgumentList ('/select,"' + $fixtureFile + '"')
            $evidence.explorerControl = Measure-ExplorerSelection $fixtureFile 'explorerControlObservation' -ExcludedHandles $appRevealHandles
        } catch {
            $evidence.explorerControl = 'unobserved-control-launch-error'
        }
        try {
            $evidence.explorerCalibration = Invoke-ExplorerObserverCalibration $fixtureFile $appRevealHandles
        } catch {
            $evidence.explorerCalibration = 'unobserved-calibration-error'
        }
    }

    $script:Step = 'save appearance'
    Open-Appearance
    $dark = Require-Control @('Dark', '다크') 'Button'
    $light = Require-Control @('Light', '라이트') 'Button'
    $changedTheme = @('Dark', '다크')
    $changeControl = $dark
    if (Is-Pressed $dark) {
        $changedTheme = @('Light', '라이트')
        $changeControl = $light
    }
    Activate-Control $changeControl
    if (-not (Wait-Observation { $control = Find-Control $changedTheme 'Button'; $control -and (Is-Pressed $control) })) {
        throw 'The chosen appearance was not selected before closing.'
    }

    $script:Step = 'restart and observe saved appearance'
    $firstPid = $script:App.Id
    if (-not $script:App.CloseMainWindow() -or -not $script:App.WaitForExit(18000)) {
        throw 'The installed window did not close normally.'
    }
    $evidence.closeExitCode = $script:App.ExitCode
    Start-App $binary $installRoot
    $evidence.restartNewProcess = $script:App.Id -ne $firstPid
    $null = Wait-Observation {
        (Find-Control @('Dark', '다크', 'Appearance', '화면', 'Settings', '설정') 'Button')
    } 35
    Open-Appearance
    $evidence.appearance = if (Is-Pressed (Require-Control $changedTheme 'Button')) { 'restored' } else { 'fail-not-restored' }
} catch {
    $evidence.blockedAt = "$script:Step ($($_.Exception.GetType().Name))"
    Write-Warning $_.Exception.Message
} finally {
    if ($script:App -and -not $script:App.HasExited) {
        try {
            if ($script:App.CloseMainWindow()) { $null = $script:App.WaitForExit(8000) }
        } catch {}
    }
    $receipt = $evidence | ConvertTo-Json -Depth 4
    $receipt | Set-Content -LiteralPath (Join-Path $EvidenceDirectory 'windows-installed-ui.json') -Encoding UTF8
    Write-Output $receipt
}

if ($evidence.blockedAt -or $evidence.clipboard.ctrlV -ne 'one-image-attached' -or
    $evidence.clipboard.menu -ne 'one-image-attached' -or $evidence.explorer -ne 'selected-exact-file' -or
    $evidence.explorerButton.matchedBy -ne 'file-reader' -or -not $evidence.explorerButton.activated -or
    $evidence.closeExitCode -ne 0 -or -not $evidence.restartNewProcess -or $evidence.appearance -ne 'restored') {
    exit 1
}
