param([ValidateSet('PreparePolicy','ScheduledPaper','PlanCheck')][string]$Mode)
throw 'PUBLIC_UNARMED_PAPER_AUTHORITY: private scoped configuration required'
$ErrorActionPreference='Stop'
if($env:COMPUTERNAME -ne 'UNCONFIGURED_OPERATOR'){exit 2}
$b=Join-Path $env:LOCALAPPDATA StockMonitor
$keys=Join-Path $b 'PaperRelay'
$py='__UNCONFIGURED_PYTHON__'
$code=Join-Path $b 'OperatorPaper-PolicyCandidate\python\ming_paper_hidden_launcher.py'
$allowed=@('2026-12-23','2026-12-24','2026-12-28','2026-12-29','2026-12-30')
$planFile=Join-Path $PSScriptRoot 'policy-template-hashes.json'
$cal=Get-Content -LiteralPath (Join-Path $b 'PaperForward-Operator\paper-calendar.json') -Raw|ConvertFrom-Json
$plan=Get-Content -LiteralPath $planFile -Raw|ConvertFrom-Json -AsHashtable
function CheckTemplate($day){
 $source=Join-Path $PSScriptRoot "operator-prep\owner-policy-$day.staged.json"
 if($day -notin $allowed -or !$plan.Contains($day) -or (Get-FileHash -LiteralPath $source).Hash -ne $plan[$day]){throw 'Policy template integrity gate'}
 $m=Get-Content -LiteralPath $source -Raw|ConvertFrom-Json
 if($m.schemaVersion -ne 1 -or $m.enabled -ne $true -or $m.session -ne $day -or $m.host -ne 'UNCONFIGURED_OPERATOR' -or $m.owner -ne 'UNCONFIGURED_OPERATOR' -or $m.authority -ne 'operator-ming-exclusive' -or $m.accountWideConfirmed -ne $false -or $null -ne $m.existingConnections -or $m.knownConflict -ne $false -or $m.operatorStop -ne $false){throw 'Policy template ownership gate'}
 $session=@($cal.calendar.sessions | Where-Object {$_.date -eq $day})
 if($session.Count -ne 1 -or ([datetimeoffset]$session[0].open_at).ToOffset([timespan]::FromHours(9)).ToString('HHmm') -ne '0900' -or ([datetimeoffset]$session[0].close_at).ToOffset([timespan]::FromHours(9)).ToString('HHmm') -ne '1530'){throw 'Calendar exact session gate'}
 return $source
}
if($Mode -eq 'PlanCheck'){
 foreach($date in $allowed){$null=CheckTemplate $date}
 if(!(Test-Path -LiteralPath $py) -or !(Test-Path -LiteralPath $code)){throw 'Python path unavailable'}
 [ordered]@{mode=$Mode;host='UNCONFIGURED_OPERATOR';allowed=$allowed;owner='UNCONFIGURED_OPERATOR';accountWideConfirmed=$false;existingConnections=$null;realOrders=$false;formalAB=$false} | ConvertTo-Json -Compress
 exit 0
}
$kst=[datetimeoffset]::UtcNow.ToOffset([timespan]::FromHours(9))
$day=$kst.ToString('yyyy-MM-dd')
if($day -notin $allowed -or $kst.ToString('HHmmss') -lt '085800' -or $kst.ToString('HHmmss') -ge '152000'){exit 2}
$source=CheckTemplate $day
$watch=Get-Content -LiteralPath "$keys/shadow-watchlist.json" -Raw | ConvertFrom-Json
$approved=@() # Public source contains no private approved symbols.
if($watch.enabled -ne $true -or $watch.session -ne $day -or @($watch.symbols).Count -ne 6 -or @(Compare-Object ($approved | Sort-Object) ($watch.symbols | Sort-Object)).Count){exit 3}
if(Test-Path -LiteralPath "$keys/shadow-ws-unverified-close.hold"){exit 4}
$inventoryPath=Join-Path $keys 'shadow-ws-slot.json'
if(Test-Path -LiteralPath $inventoryPath){
 $slot=Get-Content -LiteralPath $inventoryPath -Raw|ConvertFrom-Json
 if($slot.session -eq $day -and $slot.existingConnections -is [ValueType] -and $slot.existingConnections -ge 2){exit 4}
}
$dst=Join-Path $keys 'shadow-ws-owner-policy.json'
$desired=$plan[$day]
if(Test-Path -LiteralPath $dst){
 $oldSha=(Get-FileHash -LiteralPath $dst).Hash
 if($oldSha -ne $desired){
  $old=Get-Content -LiteralPath $dst -Raw|ConvertFrom-Json
  if($old.operatorStop -ne $false -or $old.knownConflict -ne $false -or $old.session -notin $allowed -or $old.session -ge $day -or $plan[$old.session] -ne $oldSha){exit 5}
  $tmp=Join-Path $keys ('.policy-'+[Guid]::NewGuid().ToString('N')+'.tmp')
  try {
   Copy-Item -LiteralPath $source -Destination $tmp
   if((Get-FileHash -LiteralPath $dst).Hash -ne $oldSha){exit 5}
   [IO.File]::Replace($tmp,$dst,(Join-Path $PSScriptRoot "owner-policy-replaced-$($old.session).json"))
  }finally{if(Test-Path -LiteralPath $tmp){Remove-Item -LiteralPath $tmp}}
 }
}else{
 $tmp=Join-Path $keys ('.policy-'+[Guid]::NewGuid().ToString('N')+'.tmp')
 try{Copy-Item -LiteralPath $source -Destination $tmp;[IO.File]::Move($tmp,$dst)}finally{if(Test-Path -LiteralPath $tmp){Remove-Item -LiteralPath $tmp}}
}
if((Get-FileHash -LiteralPath $dst).Hash -ne $desired){exit 5}
if($Mode -eq 'PreparePolicy'){exit 0}
if($kst.ToString('HHmmss') -lt '090100'){exit 2}
& $py -B $code '--scheduled-paper'
exit $LASTEXITCODE
