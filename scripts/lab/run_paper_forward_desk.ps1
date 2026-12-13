[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidateSet('status', 'morning', 'after-close', 'final-settle')]
    [string]$Phase,
    [Parameter(Mandatory = $true)]
    [string]$PythonPath,
    [Parameter(Mandatory = $true)]
    [string]$SettingsPath,
    [switch]$Collect
)
$ErrorActionPreference = 'Stop'
if ($Collect -and $Phase -notin @('morning', 'final-settle')) {
    throw 'Collection is allowed only for morning or final-settle.'
}
$paperPython = (Resolve-Path -LiteralPath $PythonPath).Path
$paperSettings = (Resolve-Path -LiteralPath $SettingsPath).Path
if (!(Test-Path -LiteralPath $paperPython -PathType Leaf) -or
    [System.IO.Path]::GetExtension($paperPython) -ine '.exe') {
    throw 'PythonPath must name an existing Python executable.'
}
$settings = Get-Content -LiteralPath $paperSettings -Raw -Encoding utf8 | ConvertFrom-Json -DateKind String
if ($settings.schema_version -ne 1 -or $null -eq $settings.calendar -or
    $settings.calendar.sessions -isnot [array] -or $settings.calendar.closed_dates -isnot [array]) {
    throw 'Settings must contain Paper Forward schema 1 and a verified calendar.'
}
$paperNow = [DateTimeOffset]::UtcNow.ToOffset([TimeSpan]::FromHours(9))
$paperSession = $settings.calendar.sessions | Where-Object date -EQ $paperNow.ToString('yyyy-MM-dd') | Select-Object -First 1
if ($Phase -ne 'status' -and $null -ne $paperSession) {
    $paperTime = if ($Phase -eq 'after-close') { '15:45:00' } else { '08:45:00' }
    $paperTarget = [DateTimeOffset]::Parse(
        "$($paperNow.ToString('yyyy-MM-dd'))T$paperTime+09:00",
        [System.Globalization.CultureInfo]::InvariantCulture
    )
    if ($Phase -eq 'after-close') {
        $paperClose = [DateTimeOffset]::Parse([string]$paperSession.close_at, [System.Globalization.CultureInfo]::InvariantCulture)
        if ($paperClose -gt $paperTarget) { $paperTarget = $paperClose }
    }
    while (($paperNow = [DateTimeOffset]::UtcNow.ToOffset([TimeSpan]::FromHours(9))) -lt $paperTarget) {
        $seconds = [Math]::Max(1, [Math]::Min(30, [Math]::Ceiling(($paperTarget - $paperNow).TotalSeconds)))
        Start-Sleep -Seconds $seconds
    }
}
$paperRepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$paperRunner = Join-Path $PSScriptRoot 'run_paper_1214.py'
$paperArguments = @('-X', 'utf8', '-B', $paperRunner, $Phase, '--settings', $paperSettings)
if ($Collect) { $paperArguments += '--collect' }
Push-Location -LiteralPath $paperRepoRoot
try {
    & $paperPython @paperArguments
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
