[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('preflight','morning','morning-watchdog','after-close','close-watchdog','final-settle','final-watchdog')]
    [string]$Phase,
    [ValidatePattern('^[0-9a-fA-F]{64}$')]
    [string]$SettingsSha256,
    [ValidateSet('Formal','AdmissionOnly')]
    [string]$Mode = 'Formal',
    [ValidateSet('08:45','08:52','09:05')]
    [string]$TargetSlot
)
$ErrorActionPreference = 'Stop'
if ([Environment]::MachineName -ne 'UNCONFIGURED_OPERATOR' -or $env:STOCK_MONITOR_TEST_WORKSPACE) { exit 4 }
$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
if ($project -ne '__UNCONFIGURED_PROJECT_ROOT__') { exit 4 }
$root = Join-Path $env:LOCALAPPDATA 'StockMonitor\PaperForward-Operator'
$state = Join-Path $root 'formal'
$settings = Join-Path $state 'settings.json'
$python = Join-Path $project '.venv\Scripts\python.exe'
if ($Mode -eq 'AdmissionOnly') {
    if ([Environment]::UserName -ne 'UNCONFIGURED_OPERATOR' -or
        [Environment]::GetFolderPath('LocalApplicationData') -ne '__UNCONFIGURED_LOCALAPPDATA__' -or
        $env:LOCALAPPDATA -ne [Environment]::GetFolderPath('LocalApplicationData')) { exit 4 }
    $slots = @{ '08:45'='morning'; '08:52'='morning'; '09:05'='morning-watchdog' }
    if (-not $TargetSlot -or $slots[$TargetSlot] -cne $Phase) { exit 4 }
    if (-not (Test-Path -LiteralPath $python -PathType Leaf)) {
        Write-Output 'ADMISSION_RUNTIME_UNAVAILABLE'
        exit 4
    }
    $oldPythonPath = $env:PYTHONPATH
    try {
        $env:PYTHONPATH = Join-Path $project 'src'
        $arguments = @('-P','-s','-B','-X','utf8','-m','stock_monitor.paper_admission','--phase',$Phase,'--slot',$TargetSlot)
        if ($SettingsSha256) { $arguments += @('--settings-sha256',$SettingsSha256) }
        & $python @arguments
        $observedCode = $LASTEXITCODE
    } finally {
        $env:PYTHONPATH = $oldPythonPath
    }
    if ($observedCode -eq 3) { exit 3 }
    exit 4
}
if (-not $SettingsSha256 -or $TargetSlot) {
    Write-Output 'FORMAL_SETTINGS_PIN_REQUIRED'
    exit 4
}
$started = [DateTimeOffset]::UtcNow.ToOffset([TimeSpan]::FromHours(9))
$result = 'STARTUP_BLOCKED'
$code = 4
try {
    if ((Get-FileHash -LiteralPath $settings -Algorithm SHA256).Hash -ne $SettingsSha256) {
        throw 'SETTINGS_PIN_MISMATCH'
    }
    $env:PYTHONPATH = Join-Path $project 'src'
    $arguments = @('-B','-X','utf8')
    if ($Phase -in @('morning-watchdog','close-watchdog','final-watchdog')) {
        $check = switch ($Phase) {
            'morning-watchdog' { 'morning' }
            'close-watchdog' { 'after-close' }
            'final-watchdog' { 'final-settle' }
        }
        $arguments += @((Join-Path $PSScriptRoot 'paper_watchdog.py'), $check, '--ming-root', $root)
    } else {
        $arguments += @('-m','stock_monitor.paper_ming',$Phase,'--settings-sha256',$SettingsSha256)
        if ($Phase -ne 'preflight') { $arguments += '--execute' }
    }
    $output = & $python @arguments
    $processCode = $LASTEXITCODE
    $receipt = ($output -join [Environment]::NewLine) | ConvertFrom-Json
    if ($receipt.status -cnotmatch '^[A-Z][A-Z0-9_]{1,63}$') { throw 'INVALID_PHASE_OUTPUT' }
    $result = $receipt.status
    $code = $processCode
    $output
} catch {
    if ($_.Exception.Message -in @('SETTINGS_PIN_MISMATCH','INVALID_PHASE_OUTPUT')) {
        $result = $_.Exception.Message
    }
    Write-Output $result
} finally {
    if ($Phase -ne 'preflight' -and (Test-Path -LiteralPath $state -PathType Container)) {
        $logs = Join-Path $state 'launcher'
        New-Item -ItemType Directory -Path $logs -Force | Out-Null
        $path = Join-Path $logs ($started.ToString('yyyy-MM-dd__HHmmssfff')+'__'+$Phase+'__'+$PID+'.json')
        $summary = [ordered]@{
            phase=$Phase; started_at=$started.ToString('o'); status=$result; exit_code=$code
            finished_at=[DateTimeOffset]::UtcNow.ToOffset([TimeSpan]::FromHours(9)).ToString('o')
        }
        $summary | ConvertTo-Json -Compress | Out-File -LiteralPath $path -Encoding utf8 -NoClobber
    }
}
exit $code
