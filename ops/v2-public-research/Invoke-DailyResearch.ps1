[CmdletBinding()]
param(
  [ValidateSet('Plan','PublishNativeOnly','PublishCsp')][string]$Mode='Plan',
  [Parameter(Mandatory)][string]$Date,
  [Parameter(Mandatory)][string]$CalendarSHA256,
  [string]$CalendarPath=(Join-Path $PSScriptRoot 'rolling-calendar-seed.json'),
  [string]$GsPython,
  [string]$CspPython,
  [string]$Snapshot,
  [string]$SnapshotSHA256,
  [switch]$ExecuteApproved
)
$ErrorActionPreference='Stop'
if($Date -notmatch '^\d{4}-\d{2}-\d{2}$' -or $CalendarSHA256 -notmatch '^[a-f0-9]{64}$'){throw 'Explicit date/calendar SHA required'}
$root=Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if((Split-Path -Leaf $PSScriptRoot) -ne 'v2-public-research' -or (Split-Path -Leaf (Split-Path -Parent $PSScriptRoot)) -ne 'ops'){throw 'Not installed release'}
$marker=Join-Path $root 'data\v2-public-observations\publication-authority.json';$stamp=[IO.File]::ReadAllText([IO.Path]::ChangeExtension($marker,'.sha256')).Trim()
if((Get-FileHash -LiteralPath $marker).Hash.ToLower() -ne $stamp){throw 'Publication marker SHA mismatch'}
$m=Get-Content -LiteralPath $marker -Raw|ConvertFrom-Json
if($m.machine -ne $env:COMPUTERNAME -or $m.scope -ne 'KR_REPORT_V2_PUBLISHED_OBSERVATIONS_ONLY' -or $m.formal -ne $false -or $m.fill_eligible -ne $false){throw 'Publication not armed'}
if((Get-FileHash -LiteralPath $CalendarPath).Hash.ToLower() -ne $CalendarSHA256){throw 'Calendar SHA mismatch'}
$calendar=Get-Content -LiteralPath $CalendarPath -Raw|ConvertFrom-Json
$kst=[TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTimeOffset]::UtcNow,'Korea Standard Time')
$today=$kst.ToString('yyyy-MM-dd')
if($Date -gt $today -or ($Date -eq $today -and $kst.ToString('HH:mm') -lt '20:05')){throw 'Completed-session research only'}
$day=Join-Path $root "data\v2-public-observations\incremental\$Date"
$manifests=@()
if(Test-Path -LiteralPath $day){$manifests=@(Get-ChildItem -LiteralPath $day -Directory | Where-Object {$_.Name -match '^\d{6}$' -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)} | ForEach-Object {Join-Path $_.FullName 'manifest.json'} | Where-Object {Test-Path -LiteralPath $_ -PathType Leaf})}
if($manifests.Count -gt 8){throw 'Bounded daily scope exceeded'}
if($Mode -eq 'Plan' -or !$ExecuteApproved){[pscustomobject]@{state='DRY_RUN_NO_PROVIDER';date=$Date;mode=$Mode;candidateCount=$manifests.Count;providerCalls=0;productionDBWrites=0;taskEnabled=$false}|ConvertTo-Json;exit 0}
# Calendar is independently checked by Python, never infer weekdays.
$validator=Join-Path $PSScriptRoot 'validate_session.py'
$py=if($Mode -eq 'PublishCsp'){$CspPython}else{$GsPython}
if(!$py -or !(Test-Path -LiteralPath $py -PathType Leaf)){throw 'Pinned isolated native Python unavailable'}
& $py -B $validator --date $Date --calendar $CalendarPath --calendar-sha256 $CalendarSHA256
if($LASTEXITCODE -ne 0){throw 'Verified market session unavailable'}
function Invoke-Offline([string]$Exe,[string[]]$Args,[string]$Name,[int]$Seconds){
  if($Args | Where-Object {$_ -match '[\r\n"]'}){throw 'Unsafe argument'}
  $logdir=Join-Path $root "data\v2-research-logs\$Date";[IO.Directory]::CreateDirectory($logdir)|Out-Null
  $id=[Guid]::NewGuid().ToString('N');$stdout=Join-Path $logdir "$Name-$id.out";$stderr=Join-Path $logdir "$Name-$id.err"
  $command=($Args | ForEach-Object {'"'+$_+'"'}) -join ' '
  $proc=Start-Process -FilePath $Exe -ArgumentList $command -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
  if(!$proc.WaitForExit($Seconds*1000)){try{$proc.Kill()}catch{};throw "Owned offline process timeout: $Name"}
  [pscustomobject]@{name=$Name;exitCode=$proc.ExitCode;stdout=$stdout;stderr=$stderr;providerCalls=0}
}
# Lanes fail independently. No scheduler registration, no provider, no production DB writer.
if($Mode -eq 'PublishNativeOnly'){
 $results=@()
 foreach($f in $manifests){
   $pin=(Get-FileHash -LiteralPath $f).Hash.ToLower();$code=Split-Path -Leaf (Split-Path -Parent $f)
   try{$results+=Invoke-Offline $py @('-B',(Join-Path $PSScriptRoot 'publish_risk.py'),'--manifest',$f,'--manifest-sha256',$pin) "risk-$code" 30}
   catch{$results+=[pscustomobject]@{name="risk-$code";state='FAILED_ISOLATED';error=$_.Exception.Message;providerCalls=0}}
 }
 $failed=@($results | Where-Object {$_.state -eq 'FAILED_ISOLATED' -or ($null -ne $_.exitCode -and $_.exitCode -ne 0)}).Count
 [pscustomobject]@{state=if($failed){'PARTIAL_ISOLATED_FAILURE'}elseif(!$results.Count){'NO_VERIFIED_INPUT'}else{'NATIVE_PUBLICATION_VERIFIED'};date=$Date;results=$results;failures=$failed;providerCalls=0;productionDBWrites=0}|ConvertTo-Json -Depth 6
 exit $(if($failed){2}else{0})
}
if(!$Snapshot -or $SnapshotSHA256 -notmatch '^[a-f0-9]{64}$'){throw 'Verified immutable snapshot required'}
$ans=Invoke-Offline $py @('-B',(Join-Path $PSScriptRoot 'publish_csp.py'),'--date',$Date,'--snapshot',$Snapshot,'--snapshot-sha256',$SnapshotSHA256,'--calendar',$CalendarPath,'--calendar-sha256',$CalendarSHA256) 'csp' 60
$ans|ConvertTo-Json; if($ans.exitCode -ne 0){exit 2}