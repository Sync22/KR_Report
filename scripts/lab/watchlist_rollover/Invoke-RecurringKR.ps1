param([ValidateSet('Verify','Proof','Watchlist','PreparePolicy','Paper')][string]$Mode,
      [Parameter(Mandatory=$true)][ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$ManifestSha256)
$ErrorActionPreference='Stop'
$base=$PSScriptRoot
throw 'PUBLIC_UNARMED_RECURRING_AUTHORITY: private scoped configuration required'
$manifest=Join-Path $base 'manifest.json'
if((Get-FileHash -LiteralPath $manifest).Hash -ne $ManifestSha256){throw 'RECURRING_MANIFEST_PIN'}
$m=Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
if($m.schema -ne 1 -or $m.approvalRef -cne ''){throw 'RECURRING_MANIFEST_SCHEMA'}
foreach($item in $m.files.PSObject.Properties){
 if($item.Name -cnotmatch '^[a-zA-Z0-9_-]+\.(py|json|ps1)$'){throw 'RECURRING_MANIFEST_PATH'}
 $p=Join-Path $base $item.Name
 if(((Get-Item -LiteralPath $p).Attributes -band [IO.FileAttributes]::ReparsePoint) -or (Get-FileHash -LiteralPath $p).Hash -ne $item.Value){throw 'RECURRING_SOURCE_PIN'}
}
if($Mode -eq 'Verify'){ Write-Output 'RECURRING_KIT_VERIFIED';exit 0 }
if($env:COMPUTERNAME -ne 'UNCONFIGURED_OPERATOR' -or [Environment]::UserName -ne 'UNCONFIGURED_OPERATOR' -or $base -ine '__UNCONFIGURED_RECURRING_ROOT__'){throw 'OWNER_REQUIRED'}
$python='__UNCONFIGURED_PYTHON__'
if($Mode -eq 'Paper'){
 foreach($item in $m.paperFiles.PSObject.Properties){
  if($item.Name -cnotmatch '^[a-zA-Z0-9_-]+\.(py|mjs)$'){throw 'PAPER_PIN_PATH'}
  $p=Join-Path '__UNCONFIGURED_PAPER_SOURCE_ROOT__' $item.Name
  if((Get-FileHash -LiteralPath $p).Hash -ne $item.Value){throw 'PAPER_SOURCE_PIN'}
 }
}
switch($Mode){
 'Proof' {& $python -B -E -s (Join-Path $base 'session_authority.py')}
 'Watchlist' {& $python -B -E -s (Join-Path $base 'rollover.py')}
 'PreparePolicy' {& $python -B -E -s (Join-Path $base 'recurring_owner.py') PreparePolicy}
 'Paper' {& $python -B -E -s (Join-Path $base 'recurring_owner.py') ScheduledPaper}
}
exit $LASTEXITCODE
