[CmdletBinding()]
param([Parameter(Mandatory)][string]$CalendarSHA256,[Parameter(Mandatory)][string]$GsPython,[string]$CspPython,[string]$CalendarPath=(Join-Path $PSScriptRoot 'rolling-calendar-seed.json'),[switch]$ExecuteApproved)
$ErrorActionPreference='Stop'
$date=[TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTimeOffset]::UtcNow,'Korea Standard Time').ToString('yyyy-MM-dd')
if(!$ExecuteApproved){[pscustomobject]@{state='TASK_DISABLED';date=$date;providerCalls=0}|ConvertTo-Json;exit 0}
$validator=Join-Path $PSScriptRoot 'validate_session.py'
& $GsPython -B $validator --date $date --calendar $CalendarPath --calendar-sha256 $CalendarSHA256
if($LASTEXITCODE -ne 0){[pscustomobject]@{state='SKIPPED_NONCOMPLETED_OR_UNVERIFIED_SESSION';date=$date;providerCalls=0}|ConvertTo-Json;exit 0}
$runner=Join-Path $PSScriptRoot 'Invoke-DailyResearch.ps1'
# An independent PowerShell process is used so the child script's exit status cannot abort other lanes.
$pwsh=(Get-Process -Id $PID).Path
& $pwsh -NoProfile -File $runner -Mode PublishNativeOnly -Date $date -CalendarPath $CalendarPath -CalendarSHA256 $CalendarSHA256 -GsPython $GsPython -ExecuteApproved
$riskExit=$LASTEXITCODE
$root=Split-Path -Parent (Split-Path -Parent $PSScriptRoot);$dir=Join-Path $root 'data\v2-research-snapshots';$mf=Join-Path $dir 'current.json';$cspExit=0
if($CspPython -and (Test-Path -LiteralPath $mf -PathType Leaf)){
 try{
  $m=Get-Content -LiteralPath $mf -Raw|ConvertFrom-Json
  if($m.date -ne $date -or $m.consistent_immutable_backup -ne $true -or $m.file -notmatch '^[A-Za-z0-9._-]+\.db$' -or $m.sha256 -notmatch '^[a-f0-9]{64}$'){throw 'Snapshot authority mismatch'}
  & $pwsh -NoProfile -File $runner -Mode PublishCsp -Date $date -CalendarPath $CalendarPath -CalendarSHA256 $CalendarSHA256 -CspPython $CspPython -Snapshot (Join-Path $dir $m.file) -SnapshotSHA256 $m.sha256 -ExecuteApproved
  $cspExit=$LASTEXITCODE
 }catch{$cspExit=2;[pscustomobject]@{state='CSP_INPUT_REJECTED';reason=$_.Exception.Message;providerCalls=0}|ConvertTo-Json}
}else{[pscustomobject]@{state='CSP_NO_VERIFIED_BACKUP';providerCalls=0}|ConvertTo-Json}
[pscustomobject]@{date=$date;riskExit=$riskExit;cspExit=$cspExit;providerCalls=0;productionDBWrites=0}|ConvertTo-Json
exit $(if($riskExit -ne 0 -or $cspExit -ne 0){2}else{0})