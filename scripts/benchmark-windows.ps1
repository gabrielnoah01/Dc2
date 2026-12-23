param(
    [Parameter(Mandatory)] [string] $Electron,
    [string] $Rust,
    [ValidateRange(5, 120)] [int] $WarmupSeconds = 20,
    [ValidateRange(5, 120)] [int] $Samples = 15
)

$ErrorActionPreference = 'Stop'

function Get-AppProcesses([int] $RootId, [string] $RootName = 'Only.exe') {
    $escaped = $RootName.Replace("'", "''")
    $filter = "ProcessId = $RootId OR Name = '$escaped' OR Name = 'Only.exe' OR Name = 'msedgewebview2.exe'"
    $processes = Get-CimInstance Win32_Process -Filter $filter
    $ids = [System.Collections.Generic.HashSet[int]]::new()
    [void] $ids.Add($RootId)

    do {
        $count = $ids.Count
        foreach ($entry in $processes) {
            if ($ids.Contains([int] $entry.ParentProcessId)) {
                [void] $ids.Add([int] $entry.ProcessId)
            }
        }
    } while ($ids.Count -ne $count)

    Get-Process -Id @($ids) -ErrorAction SilentlyContinue
}

function Measure-App([string] $Executable, [hashtable] $Environment, [string] $Stack) {
    $rootName = [IO.Path]::GetFileName($Executable)
    $psi = [System.Diagnostics.ProcessStartInfo]::new($Executable)
    $psi.UseShellExecute = $false
    foreach ($entry in $Environment.GetEnumerator()) {
        $psi.Environment[$entry.Key] = [string] $entry.Value
    }
    $process = [System.Diagnostics.Process]::Start($psi)
    try {
        $deadline = [DateTime]::UtcNow.AddSeconds(30)
        while (-not $process.MainWindowHandle) {
            if ($process.HasExited -or [DateTime]::UtcNow -gt $deadline) {
                throw "$Stack did not open its main window."
            }
            Start-Sleep -Milliseconds 500
            $process.Refresh()
        }
        Start-Sleep -Seconds $WarmupSeconds

        $cpu = 0.0
        $peakProcesses = 0
        $previous = @{}
        $privateMiB = [System.Collections.Generic.List[double]]::new()
        $workingSetMiB = [System.Collections.Generic.List[double]]::new()
        $clock = [System.Diagnostics.Stopwatch]::StartNew()

        for ($sample = 0; $sample -le $Samples; $sample++) {
            if ($process.HasExited) { throw "$Stack closed during measurement." }
            $tree = @(Get-AppProcesses $process.Id $rootName)
            $peakProcesses = [Math]::Max($peakProcesses, $tree.Count)
            $current = @{}
            foreach ($item in $tree) {
                $key = "$($item.Id):$($item.StartTime.Ticks)"
                $current[$key] = [double] $item.CPU
                if ($previous.ContainsKey($key)) { $cpu += $current[$key] - $previous[$key] }
            }
            $previous = $current
            if ($sample -gt 0) {
                $privateMiB.Add(($tree | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB)
                $workingSetMiB.Add(($tree | Measure-Object WorkingSet64 -Sum).Sum / 1MB)
            }
            if ($sample -lt $Samples) { Start-Sleep -Seconds 1 }
        }
        $clock.Stop()

        [PSCustomObject] @{
            Stack = $Stack
            Seconds = [Math]::Round($clock.Elapsed.TotalSeconds, 2)
            ProcessCount = $peakProcesses
            PrivateMemoryMiB = [Math]::Round(($privateMiB | Measure-Object -Average).Average, 2)
            WorkingSetMiB = [Math]::Round(($workingSetMiB | Measure-Object -Average).Average, 2)
            HostCpuPercent = [Math]::Round(100 * $cpu / $clock.Elapsed.TotalSeconds / [Environment]::ProcessorCount, 3)
        }
    } finally {
        if (-not $process.HasExited) {
            $tree = @(Get-AppProcesses $process.Id $rootName)
            $process.Kill()
            foreach ($child in $tree) {
                if ($child.Id -ne $process.Id) {
                    Stop-Process -InputObject $child -ErrorAction SilentlyContinue
                }
            }
        }
        [void] $process.WaitForExit(10000)
    }
}

$electronSource = Get-Item -LiteralPath $Electron
$rustSource = if ($Rust) { Get-Item -LiteralPath $Rust }
$tempParent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$temp = Join-Path $tempParent "only-benchmark-$([Guid]::NewGuid().ToString('N'))"
[void] (New-Item -ItemType Directory -Path $temp)

try {
    $electronCopy = Join-Path $temp 'electron'
    Copy-Item -LiteralPath $electronSource.DirectoryName -Destination $electronCopy -Recurse
    $asar = Join-Path $electronCopy 'resources\app.asar'
    $app = Join-Path $electronCopy 'resources\app'
    $electronProfile = Join-Path $temp 'electron-profile'
    [void] (New-Item -ItemType Directory -Path $electronProfile)

    Push-Location (Join-Path $PSScriptRoot '..')
    try {
        node -e "require('@electron/asar').extractAll(process.argv[1], process.argv[2])" $asar $app
        if ($LASTEXITCODE -ne 0) { throw 'Could not extract the legacy app.' }
    } finally { Pop-Location }

    $manifest = Get-Content (Join-Path $app 'package.json') -Raw | ConvertFrom-Json
    $entryPoint = Join-Path $app $manifest.main
    $bootstrap = @'
const benchmarkApp = require('electron').app;
benchmarkApp.setPath('userData', process.env.ONLY_BENCHMARK_PROFILE);
benchmarkApp.setLoginItemSettings = () => {};
'@ + "`n"
    $entrySource = [IO.File]::ReadAllText($entryPoint)
    $strictDirective = '"use strict";'
    if ($entrySource.StartsWith($strictDirective, [StringComparison]::Ordinal)) {
        $entrySource = $strictDirective + "`n" + $bootstrap + $entrySource.Substring($strictDirective.Length)
    } else {
        $entrySource = $bootstrap + $entrySource
    }
    [IO.File]::WriteAllText($entryPoint, $entrySource)
    Move-Item -LiteralPath $asar -Destination (Join-Path $temp 'legacy-source.asar')

    Measure-App (Join-Path $electronCopy $electronSource.Name) @{
        ONLY_BENCHMARK_PROFILE = $electronProfile
        PORTABLE_EXECUTABLE_FILE = $electronSource.FullName
    } "Electron $($manifest.version)"

    if ($rustSource) {
        Measure-App $rustSource.FullName @{
            ONLY_DATA_DIR = Join-Path $temp 'rust-profile'
            ONLY_ALLOW_MULTIPLE = '1'
        } "Rust $($rustSource.VersionInfo.ProductVersion)"
    }
} finally {
    $expectedPrefix = Join-Path $tempParent 'only-benchmark-'
    if ([IO.Path]::GetFullPath($temp).StartsWith($expectedPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $temp -Recurse -Force
    }
}
