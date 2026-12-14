$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../../scripts/complete-production-hotfix.ps1')
Add-Type -AssemblyName System.IO.Compression.FileSystem

$temp = Join-Path ([IO.Path]::GetTempPath()) ('nantong-retention-tests-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($temp)
$app = 'C:\fixture\nantong-schedule'
$dummy = 'a' * 64

function Check($condition, $label) { if (!$condition) { throw "FAIL: $label" } }
function Write-Json($dir, $name, $data) { Save-RetentionJson (Join-Path $dir ($name + '.json')) $data }
function Add-ZipBytes($zip, $name, [byte[]]$bytes) {
  $entry = $zip.CreateEntry($name)
  $stream = $entry.Open()
  try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
}
function New-Release($root, [int]$number, $prior, [switch]$NoOldNotice, [switch]$Shared) {
  $dir = Join-Path $root "output/round-$number"
  $official = if ($Shared) { Join-Path $root 'output/hotfix' } else { Join-Path $dir 'official' }
  [void][IO.Directory]::CreateDirectory($dir)
  [void][IO.Directory]::CreateDirectory($official)
  $stamp = '20261214-{0:d2}0000' -f $number
  $id = 'nantong-safe-full-runtime-hotfix-' + $stamp
  $outer = Join-Path $official ('nantong-one-click-hotfix-' + $stamp + '.zip')
  $inner = Join-Path $official ($id + '.zip')
  $manifest = '{"packageId":"' + $id + '"}'
  [byte[]]$bytes = [Text.Encoding]::UTF8.GetBytes($manifest)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $manifestSha = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '') }
  finally { $sha.Dispose() }
  $z = [IO.Compression.ZipFile]::Open($inner, 'Create')
  try { Add-ZipBytes $z 'hotfix-manifest.json' $bytes } finally { $z.Dispose() }
  $z = [IO.Compression.ZipFile]::Open($outer, 'Create')
  try { Add-ZipBytes $z '_hotfix-payload/hotfix-package.zip' ([IO.File]::ReadAllBytes($inner)) } finally { $z.Dispose() }
  $innerSha = Get-RetentionSha $inner
  $outerSha = Get-RetentionSha $outer
  [IO.File]::WriteAllText($inner + '.sha256', $innerSha)
  [IO.File]::WriteAllText($outer + '.sha256', $outerSha)
  $r = [ordered]@{ deploymentId = $id; appRoot = $app; installerSha256 = $dummy; receiptChecksum = ([string]$number * 64) }
  $j = [ordered]@{ deploymentId = $id; appRoot = $app; intent = 'deploy'; phase = 'finalized'; transactionChecksum = 'f' + ([string]$number * 63) }
  $meta = [ordered]@{ packageId = $id; baselineId = $prior.id; appRoot = $app; installerSha256 = $dummy; manifestSha256 = $manifestSha;
    archivePath = $inner; outerPath = $outer; archiveSha256 = $innerSha; outerSha256 = $outerSha }
  $install = [ordered]@{ packageId = $id; verifiedSuccess = $true; pending = $false; maintenancePresent = $false;
    runtimeInstallationVerified = $true; receiptManifestBound = $true; otherServicesUnchanged = $true; configurationPreserved = $true;
    runtime = @{ pid = 9900 }; receipt = $r; journal = $j;
    result = [ordered]@{ packageId = $id; installerExitCode = 0; nodePid = 9900; receiptId = $id; phase = 'finalized';
      baselineRestartedAfterFailure = $false; baselineReceiptSha256 = $dummy; completedAt = "2026-12-14T0${number}:05:00Z" } }
  Write-Json $dir 'release-metadata' $meta
  Write-Json $dir 'production-final-hotfix-installed-release' $r
  Write-Json $dir 'production-final-hotfix-transaction' $j
  if ($prior) {
    Write-Json $dir 'production-baseline-authenticated' @{ receipt = $prior.Receipt; journal = $prior.Journal; completeManifestMatched = $true;
      readOnly = $true; receiptFileSha256 = $dummy; journalFileSha256 = $dummy }
  }
  Write-Json $dir 'production-dispatch' @{ packageId = $id; ok = $true; dispatched = $true; at = "2026-12-14T0${number}:00:00Z" }
  Write-Json $dir 'production-verify' $install
  $a = [ordered]@{ packageId = $id; runningVerified = $true; configurationPreserved = $true; otherServicesUnchanged = $true; businessAcceptancePassed = $true;
    archiveSha256 = $innerSha; productionVerificationSha256 = (Get-RetentionSha (Join-Path $dir 'production-verify.json')) }
  $notice = [ordered]@{ phase = 'end'; packageId = $id; messageId = "om_fixture$number"; cardSha256 = $dummy; verified = $true }
  if (!$NoOldNotice) {
    Write-Json $dir 'production-acceptance' $a
    Write-Json $dir 'end-notice-proof' $notice
    Write-Json $dir 'end-notice-receipt' $notice
  }
  [pscustomobject]@{ id = $id; Dir = $dir; Inner = $inner; Outer = $outer; Receipt = $r; Journal = $j; Install = $install;
    Meta = $meta; Accept = $a; Notice = $notice; AcceptancePath = (Join-Path $dir 'production-acceptance.json') }
}

function New-Fixture($name, [switch]$OldInHotfix) {
  $root = Join-Path $temp $name
  [void][IO.Directory]::CreateDirectory((Join-Path $root 'docs/engineering'))
  $ledgerPath = Join-Path $root 'docs/engineering/production-release-state.json'
  $ledger = @{ application = 'nantong-schedule'; production = @{ applicationRoot = $app }; pendingRelease = $null; nextReleaseBlocked = $false }
  Save-RetentionJson $ledgerPath $ledger
  $old = New-Release $root 1 $null -NoOldNotice -Shared:$OldInHotfix
  $previous = New-Release $root 2 $old -NoOldNotice
  $current = New-Release $root 3 $previous
  [pscustomobject]@{ Root = $root; Old = $old; Previous = $previous; Current = $current; Ledger = $ledger; LedgerPath = $ledgerPath }
}
function Close-Fixture($f) { Invoke-ProductionHotfixCloseout $f.Root $f.Current.AcceptancePath -Only }
function Assert-Throws([scriptblock]$run, [string]$message) {
  $caught = $null
  try { & $run } catch { $caught = $_.Exception.Message }
  Check ($caught -like "*$message*") "Expected '$message', got '$caught'"
}

try {
  $f = New-Fixture 'three' -OldInHotfix
  $copy = Join-Path $f.Root 'output/round-1/noncanonical.zip'
  Copy-Item -LiteralPath $f.Old.Outer -Destination $copy
  $ledgerSha = Get-RetentionSha $f.LedgerPath
  $result = Close-Fixture $f
  Check ($result.status -eq 'completed' -and $result.deleted.Count -eq 4 -and $result.releasedBytes -gt 0) "Three versions: $($result | ConvertTo-Json -Depth 10 -Compress)"
  $plan = Read-RetentionJson (Join-Path $f.Current.Dir 'cleanup-plan.json')
  Check ($plan.delete.Count -eq 4 -and $plan.keep.Count -eq 4 -and $plan.rollbackPackageId -ceq $f.Previous.id) 'Exact plan and actual predecessor leaving both complete'
  foreach ($p in @($f.Current.Inner, $f.Current.Outer, $f.Previous.Inner, $f.Previous.Outer, $copy, (Join-Path $f.Old.Dir 'production-verify.json'))) { Check (Test-Path -LiteralPath $p) "Preserved $p" }
  Check ((Get-RetentionSha $f.LedgerPath) -eq $ledgerSha) 'Does not update ledger'
  $result = Close-Fixture $f
  Check ($result.status -eq 'completed' -and $result.deleted.Count -eq 0) "Idempotent retry: $($result.errors)"
  Check (@(Get-ChildItem -LiteralPath $f.Current.Dir -Filter 'cleanup-*-result.json').Count -eq 2) 'Retry retains the separate first-attempt statistics'
  Assert-Throws { Invoke-ProductionHotfixCloseout $f.Root $f.Old.AcceptancePath -Only } 'production-acceptance.json'

  $f = New-Fixture 'mirror'
  $mirrorDir = Join-Path $f.Root 'output/hotfix'
  [void][IO.Directory]::CreateDirectory($mirrorDir)
  foreach ($p in @($f.Old.Outer, $f.Old.Inner, ($f.Old.Outer + '.sha256'), ($f.Old.Inner + '.sha256'))) { Copy-Item -LiteralPath $p -Destination $mirrorDir }
  $result = Close-Fixture $f
  Check ($result.deleted.Count -eq 8 -and @(Get-ChildItem -LiteralPath $mirrorDir).Count -eq 0) 'Verified same-name, same-SHA mirrors are deleted too'

  $f = New-Fixture 'stale'
  $next = New-Release $f.Root 4 $f.Current
  Assert-Throws { Close-Fixture $f } 'Stale or competing production closeout'
  Check (Test-Path -LiteralPath $f.Old.Outer) 'Stale not destructive'
  $next.Install.result.phase = 'rolledBack'
  Write-Json $next.Dir 'production-verify' $next.Install
  Assert-Throws { Invoke-ProductionHotfixCloseout $f.Root $next.AcceptancePath -Only } 'No matching finalized installation'
  Assert-Throws { Close-Fixture $f } 'Stale or competing production closeout'
  Check (Test-Path -LiteralPath $f.Old.Outer) 'Rolled-back successor leaves archives intact'

  $f = New-Fixture 'acceptance'
  $f.Current.Accept.runningVerified = $false
  Write-Json $f.Current.Dir 'production-acceptance' $f.Current.Accept
  Assert-Throws { Close-Fixture $f } 'business acceptance absent, failed or mismatched'
  $f.Current.Accept.runningVerified = $true
  $f.Current.Accept.Remove('businessAcceptancePassed')
  Write-Json $f.Current.Dir 'production-acceptance' $f.Current.Accept
  Assert-Throws { Close-Fixture $f } 'business acceptance absent, failed or mismatched'
  $f.Current.Accept.businessAcceptancePassed = 'true'
  Write-Json $f.Current.Dir 'production-acceptance' $f.Current.Accept
  Assert-Throws { Close-Fixture $f } 'business acceptance absent, failed or mismatched'
  $f.Current.Accept.businessAcceptancePassed = $true
  $f.Current.Accept.runningVerified = 'true'
  Write-Json $f.Current.Dir 'production-acceptance' $f.Current.Accept
  Assert-Throws { Close-Fixture $f } 'business acceptance absent, failed or mismatched'
  $f.Current.Accept.runningVerified = $true
  $f.Current.Accept.productionVerificationSha256 = 'b' * 64
  Write-Json $f.Current.Dir 'production-acceptance' $f.Current.Accept
  Assert-Throws { Close-Fixture $f } 'business acceptance absent, failed or mismatched'
  Check (Test-Path -LiteralPath $f.Old.Outer) 'Failed/unbound acceptance has no deletion'

  $f = New-Fixture 'typed-proofs'
  $f.Current.Install.pending = 'false'
  Write-Json $f.Current.Dir 'production-verify' $f.Current.Install
  Assert-Throws { Close-Fixture $f } 'No matching finalized installation'
  Write-Json $f.Current.Dir 'production-verify' ($f.Current.Install | ForEach-Object { $_.pending = $false; $_ })
  $f.Current.Accept.productionVerificationSha256 = Get-RetentionSha (Join-Path $f.Current.Dir 'production-verify.json')
  Write-Json $f.Current.Dir 'production-acceptance' $f.Current.Accept
  $dispatch = Read-RetentionJson (Join-Path $f.Current.Dir 'production-dispatch.json')
  $dispatch.ok = 'true'
  Write-Json $f.Current.Dir 'production-dispatch' $dispatch
  Assert-Throws { Close-Fixture $f } 'Current deployment dispatch not verified'
  $dispatch.ok = $true
  Write-Json $f.Current.Dir 'production-dispatch' $dispatch
  $f.Current.Notice.verified = 'true'
  Write-Json $f.Current.Dir 'end-notice-proof' $f.Current.Notice
  Assert-Throws { Close-Fixture $f } 'Missing or mismatched end-card readback'

  $f = New-Fixture 'incomplete'
  [IO.File]::AppendAllText($f.Previous.Outer, 'corrupt')
  $result = Close-Fixture $f
  Check ($result.status -eq 'blocked' -and $result.releasedBytes -eq 0 -and (Test-Path -LiteralPath $f.Old.Outer)) 'Corrupt rollback bundle blocks all deletion'

  $f = New-Fixture 'references'
  $f.Ledger.production.deploymentId = $f.Old.id
  Save-RetentionJson $f.LedgerPath $f.Ledger
  $result = Close-Fixture $f
  Check ($result.deleted.Count -eq 0 -and $result.skipped[0].packageId -eq $f.Old.id) 'Lagging ledger pins old package'
  $f.Ledger.production.Remove('deploymentId')
  $f.Ledger.pendingRelease = @{ deploymentId = $f.Current.id }
  Save-RetentionJson $f.LedgerPath $f.Ledger
  $result = Close-Fixture $f
  Check ($result.endReadback -and $result.status -eq 'blocked' -and $result.errors[0] -like '*ledger has unresolved work*') 'Pending cleanup does not undo the successful end-card readback'
  $f.Ledger.pendingRelease = $null
  Save-RetentionJson $f.LedgerPath $f.Ledger
  Write-Json (Join-Path $f.Root 'output') 'cleanup-protected' @{ schemaVersion = 1; packageIds = @(); paths = @((Split-Path $f.Old.Outer -Parent)) }
  $result = Close-Fixture $f
  Check ($result.deleted.Count -eq 0 -and $result.skipped[0].reason -like '*Protected path*') 'Protected paths pin whole package'

  $f = New-Fixture 'locks'
  $building = [IO.File]::Open((Join-Path $f.Root 'output/.nantong-full-runtime-hotfix-build.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
  try { Assert-Throws { Close-Fixture $f } 'lock' } finally { $building.Dispose() }
  $oldInUse = [IO.File]::Open($f.Old.Outer, 'Open', 'Read', 'Read')
  try { $result = Close-Fixture $f; Check ($result.deleted.Count -eq 0 -and $result.deferred.Count -eq 1 -and $result.status -eq 'partial') 'Archive in use keeps whole historic version and reports retry' }
  finally { $oldInUse.Dispose() }
  $result = Close-Fixture $f
  Check ($result.deleted.Count -eq 4 -and $result.status -eq 'completed') 'Released lock allows retry'

  $f = New-Fixture 'wrong-path'
  $outside = Join-Path $temp 'unrelated.zip'
  Copy-Item -LiteralPath $f.Old.Outer -Destination $outside
  $f.Old.Meta.outerPath = $outside
  Write-Json $f.Old.Dir 'release-metadata' $f.Old.Meta
  $result = Close-Fixture $f
  Check ($result.deleted.Count -eq 0 -and $result.skipped[0].reason -like '*outside official destinations*' -and (Test-Path -LiteralPath $outside)) 'Similar out-of-scope archive untouched'

  $f = New-Fixture 'send'
  $noticePath = Join-Path $f.Current.Dir 'release-notice.cjs'
  $data = $f.Current.Notice | ConvertTo-Json -Compress
  $stub = @"
const fs = require('node:fs'), path = require('node:path');
if (process.argv[2] !== 'end' || process.argv[3] !== 'send') process.exit(3);
const data = $data;
fs.writeFileSync(path.join(__dirname, 'end-notice-receipt.json'), JSON.stringify(data), {flag:'wx'});
fs.writeFileSync(path.join(__dirname, 'end-notice-proof.json'), JSON.stringify(data), {flag:'wx'});
"@
  [IO.File]::Delete((Join-Path $f.Current.Dir 'end-notice-proof.json'))
  [IO.File]::Delete((Join-Path $f.Current.Dir 'end-notice-receipt.json'))
  [IO.File]::WriteAllText($noticePath, $stub)
  $f.Current.Meta.noticeToolSha256 = Get-RetentionSha $noticePath
  Write-Json $f.Current.Dir 'release-metadata' $f.Current.Meta
  Assert-Throws { Close-Fixture $f } 'requires an existing end-card'
  $result = Invoke-ProductionHotfixCloseout $f.Root $f.Current.AcceptancePath
  Check ($result.endReadback -and $result.deleted.Count -eq 4) 'Normal closeout sends and reads fake receipt before auto-cleanup'
  $result = Invoke-ProductionHotfixCloseout $f.Root $f.Current.AcceptancePath
  Check ($result.endReadback -and $result.deleted.Count -eq 0) 'Normal closeout retry does not repeat notice'
  'PASS: isolated retention, idempotency, stale/rollback, acceptance, incomplete backup, pins, locks, confinement and fake notice'
} finally {
  $verified = [IO.Path]::GetFullPath($temp)
  $fixtureBase = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
  if ($verified.StartsWith($fixtureBase + 'nantong-retention-tests-', [StringComparison]::OrdinalIgnoreCase) -and
      (Split-Path $verified -Parent).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar -ieq $fixtureBase) {
    Remove-Item -LiteralPath $verified -Recurse -Force
  }
}
