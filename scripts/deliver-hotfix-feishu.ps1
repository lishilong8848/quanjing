param([Parameter(Mandatory=$true)][string]$DeliveryPath,[switch]$DeleteLocalZip,[ValidateSet('deliver','restore')][string]$Mode='deliver')
$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if($Mode -eq 'restore' -and $DeleteLocalZip){throw 'Restoration cannot delete ZIPs'}
if(-not [IO.Path]::IsPathRooted($DeliveryPath)){$DeliveryPath=Join-Path $root $DeliveryPath}
$DeliveryPath=[IO.Path]::GetFullPath($DeliveryPath)
$leases=New-Object 'System.Collections.Generic.List[System.IO.FileStream]'
try {
 foreach($p in @((Join-Path $root 'output/.nantong-full-runtime-hotfix-build.lock'),(Join-Path $root '.nantong-full-runtime-hotfix-build.lock'))){$leases.Add([IO.File]::Open($p,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None))}
 $launcher=(Get-Command lark-cli.ps1 -ErrorAction Stop).Source
 $entry=Join-Path (Split-Path $launcher -Parent) 'node_modules/@larksuite/cli/scripts/run.js'
 Push-Location $root
 try {
  $cliArgs=@($DeliveryPath,$entry)
  if($Mode -eq 'restore'){$cliArgs+='restore'}
  $output=& (Join-Path $root 'output/runtime-tools/node-v24.15.0-win-x64/node.exe') (Join-Path $PSScriptRoot 'deliver-hotfix-feishu.mjs') @cliArgs
  if($LASTEXITCODE -ne 0){throw 'Feishu delivery incomplete; ZIP retained'}
 } finally {Pop-Location}
 $r=($output -join "`n")|ConvertFrom-Json
 if($Mode -eq 'restore'){
  $output
  return
 }
 if(-not $r.downloadVerified -or -not $r.fileMessageId -or -not $r.metadataMessageId){throw 'Delivery proof incomplete'}
 if($DeleteLocalZip){Write-Warning '-DeleteLocalZip is retired; formal production closeout owns package retention'}
 $output
} finally {foreach($lease in $leases){$lease.Dispose()}}
