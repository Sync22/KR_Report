param([string]$ApprovedWebBuildId = "")

$ErrorActionPreference = "Stop"

$ProjectRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$Python = Join-Path $ProjectRoot ".venv\Scripts\python.exe"
if (-not (Test-Path -LiteralPath $Python)) {
    Write-Error "Python runtime not found: $Python. Create the project .venv before running realtime-first review snapshots."
}

$LogDir = Join-Path $ProjectRoot "data\logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$LogFile = Join-Path $LogDir "realtime-first-review-snapshot.log"

# The operator supplies the exact approved active build pin. Never infer approval
# from whichever build happens to be on disk, and never inherit stale pin state.
if ($ApprovedWebBuildId) {
    if ($ApprovedWebBuildId -cnotmatch '^[A-Za-z0-9_-]{8,128}$') { throw "Invalid approved web build pin" }
    $env:STOCK_MONITOR_BRIEFING_SHARED_BUILD_ID = $ApprovedWebBuildId
} else {
    Remove-Item Env:STOCK_MONITOR_BRIEFING_SHARED_BUILD_ID -ErrorAction SilentlyContinue
}

Push-Location $ProjectRoot
try {
    & $Python -m stock_monitor realtime-first-review-snapshot --date today --time 15:00 --output-dir data/reviews/realtime-first *>> $LogFile
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
