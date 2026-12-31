param(
    [string]$PythonExe = "python",
    [ValidateSet("mood", "lunch", "preclose")]
    [string]$Slot = "mood",
    [int]$Limit = 5,
    [ValidatePattern('^[A-Za-z0-9_-]{8,128}$')]
    [string]$ApprovedWebBuildId,
    [switch]$DryRun,
    [switch]$AllowLate
)

$ErrorActionPreference = "Stop"
if (-not $DryRun -and [Environment]::MachineName -ne 'UNCONFIGURED_OPERATOR') { exit 4 }
$projectRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "resolve_project_python.ps1")
$PythonExe = Resolve-StockMonitorPython -ProjectRoot $projectRoot -PythonExe $PythonExe
Set-Location $projectRoot
$srcPath = Join-Path $projectRoot "src"
if (Test-Path -LiteralPath $srcPath) {
    $env:PYTHONPATH = if ($env:PYTHONPATH) { "$srcPath$([IO.Path]::PathSeparator)$env:PYTHONPATH" } else { $srcPath }
}
$env:PYTHONUTF8 = "1"
$env:PYTHONIOENCODING = "utf-8"
$env:STOCK_MONITOR_PAPER_BRIEFING_ENABLED = "1"
if ($ApprovedWebBuildId -and -not $DryRun) {
    $env:STOCK_MONITOR_BRIEFING_SHARED_BUILD_ID = $ApprovedWebBuildId
}

$args = @(
    "-m",
    "stock_monitor",
    "scheduled-market-briefing-slot",
    "--slot",
    $Slot,
    "--limit",
    "$Limit"
)
if ($DryRun) {
    $args += "--dry-run"
}
if ($AllowLate) {
    $args += "--allow-late"
}

& $PythonExe @args
$briefingExitCode = $LASTEXITCODE

exit $briefingExitCode
