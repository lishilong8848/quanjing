#Requires -Version 5.1
[CmdletBinding()]
param([string]$AcceptancePath, [switch]$CleanupOnly)

function Assert-Retention($Condition, [string]$Reason) {
  if (-not $Condition) { throw $Reason }
}

function Get-RetentionPath([string]$Path) {
  $full = [IO.Path]::GetFullPath($Path)
  for ($p = $full; $p; $p = [IO.Path]::GetDirectoryName($p)) {
    $item = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
    Assert-Retention (!$item -or !(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.LinkType)) "Linked path: $p"
  }
  $full
}

function Read-RetentionJson([string]$Path) {
  Get-Content -Raw -Encoding UTF8 -LiteralPath (Get-RetentionPath $Path) | ConvertFrom-Json
}

function Get-RetentionSha([string]$Path, [switch]$Exclusive) {
  $Path = Get-RetentionPath $Path
  if ($Exclusive) {
    $stream = [IO.File]::Open($Path, 'Open', 'Read', 'None')
    try { (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash } finally { $stream.Dispose() }
  } else { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
}

function Save-RetentionJson([string]$Path, $Data) {
  $Path = Get-RetentionPath $Path
  $temp = "$Path.$([guid]::NewGuid().ToString('N')).tmp"
  [IO.File]::WriteAllText($temp, ($Data | ConvertTo-Json -Depth 16), [Text.UTF8Encoding]::new($false))
  if ([IO.File]::Exists($Path)) {
    $backup = "$temp.bak"
    $sha = Get-RetentionSha $temp
    [IO.File]::Replace($temp, $Path, $backup)
    Assert-Retention ((Get-RetentionSha $Path) -ieq $sha) "JSON replacement did not verify: $Path"
    [IO.File]::Delete((Get-RetentionPath $backup))
  } else { [IO.File]::Move($temp, $Path) }
}

function Test-RetentionId($Id) { $Id -is [string] -and $Id -cmatch '^nantong-safe-full-runtime-hotfix-\d{8}-\d{6}$' }
function Test-RetentionSha($Sha) { $Sha -is [string] -and $Sha -match '^[0-9a-f]{64}$' }
function Test-RetentionTrue($Value) { $Value -is [bool] -and $Value }
function Test-RetentionFalse($Value) { $Value -is [bool] -and !$Value }

function Test-RetentionBusiness($Acceptance) {
  $confirmed = $false
  foreach ($name in @('businessAcceptancePassed', 'compiledBusinessPassed', 'realApplicantAcceptanceComplete', 'passed')) {
    $property = $Acceptance.PSObject.Properties[$name]
    if (!$property) { continue }
    if ($property.Value -isnot [bool] -or !$property.Value) { return $false }
    if ($name -ne 'passed') { $confirmed = $true }
  }
  $confirmed
}

function Get-RetentionInstall($Release) {
  $id = $Release.Meta.packageId
  $v = Read-RetentionJson (Join-Path $Release.Dir 'production-verify.json')
  $r = Read-RetentionJson (Join-Path $Release.Dir 'production-final-hotfix-installed-release.json')
  $j = Read-RetentionJson (Join-Path $Release.Dir 'production-final-hotfix-transaction.json')
  Assert-Retention ((Test-RetentionTrue $v.verifiedSuccess) -and (Test-RetentionFalse $v.pending) -and (Test-RetentionFalse $v.maintenancePresent) -and
    (Test-RetentionTrue $v.runtimeInstallationVerified) -and (Test-RetentionTrue $v.receiptManifestBound) -and
    (Test-RetentionTrue $v.otherServicesUnchanged) -and (Test-RetentionTrue $v.configurationPreserved) -and
    $v.packageId -ceq $id -and $v.result.packageId -ceq $id -and $v.result.receiptId -ceq $id -and
    $v.result.installerExitCode -eq 0 -and $v.result.phase -ceq 'finalized' -and !$v.result.failure -and
    (Test-RetentionFalse $v.result.baselineRestartedAfterFailure) -and $v.result.nodePid -gt 0 -and
    $v.result.nodePid -eq $v.runtime.pid -and $j.intent -ceq 'deploy' -and $j.phase -ceq 'finalized' -and
    $r.deploymentId -ceq $id -and $j.deploymentId -ceq $id -and
    $r.appRoot -ieq $Release.Meta.appRoot -and $j.appRoot -ieq $Release.Meta.appRoot -and
    (Test-RetentionSha $r.receiptChecksum) -and (Test-RetentionSha $j.transactionChecksum) -and
    (Test-RetentionSha $Release.Meta.installerSha256) -and $r.installerSha256 -ieq $Release.Meta.installerSha256 -and
    (ConvertTo-Json $r -Depth 80 -Compress) -ceq (ConvertTo-Json $v.receipt -Depth 80 -Compress) -and
    (ConvertTo-Json $j -Depth 80 -Compress) -ceq (ConvertTo-Json $v.journal -Depth 80 -Compress)) "No matching finalized installation: $id"
  $v
}

function Get-RetentionPredecessor($Release, $Install, $Index) {
  $id = $Release.Meta.baselineId
  Assert-Retention ((Test-RetentionId $id) -and $Index.ContainsKey($id) -and @($Index[$id]).Count -eq 1) "Previous release missing or ambiguous: $id"
  $p = $Index[$id][0]
  $v = Get-RetentionInstall $p
  $b = Read-RetentionJson (Join-Path $Release.Dir 'production-baseline-authenticated.json')
  Assert-Retention ((Test-RetentionTrue $b.readOnly) -and (Test-RetentionTrue $b.completeManifestMatched) -and
    (Test-RetentionSha $b.receiptFileSha256) -and (Test-RetentionSha $b.journalFileSha256) -and
    $b.receiptFileSha256 -ieq $Install.result.baselineReceiptSha256 -and
    $b.receipt.deploymentId -ceq $id -and $b.journal.deploymentId -ceq $id -and
    $b.receipt.appRoot -ieq $p.Meta.appRoot -and $b.journal.appRoot -ieq $p.Meta.appRoot -and
    $b.journal.intent -ceq 'deploy' -and $b.journal.phase -ceq 'finalized' -and
    $b.receipt.receiptChecksum -ieq $v.receipt.receiptChecksum -and
    $b.journal.transactionChecksum -ieq $v.journal.transactionChecksum -and
    [DateTimeOffset]$v.result.completedAt -lt [DateTimeOffset]$Install.result.completedAt) "Authenticated rollback link mismatch: $id"
  [pscustomobject]@{ Release = $p; Install = $v }
}

function Get-RetentionFiles($Release, [string]$OutputRoot, [switch]$IncludeMirrors) {
  $m = $Release.Meta
  $outer = $m.packageId.Replace('nantong-safe-full-runtime-hotfix-', 'nantong-one-click-hotfix-') + '.zip'
  $inner = $m.packageId + '.zip'
  foreach ($f in @(@{ Name = $outer; Path = $m.outerPath; Sha = $m.outerSha256; Type = 'outer' },
                    @{ Name = $inner; Path = $m.archivePath; Sha = $m.archiveSha256; Type = 'inner' })) {
    Assert-Retention ($f.Path -and [IO.Path]::IsPathRooted($f.Path) -and (Test-RetentionSha $f.Sha)) "Missing canonical archive metadata: $($m.packageId)"
    $path = Get-RetentionPath $f.Path
    $official = [IO.Path]::GetFullPath((Join-Path (Join-Path $Release.Dir 'official') $f.Name))
    $shared = [IO.Path]::GetFullPath((Join-Path (Join-Path $OutputRoot 'hotfix') $f.Name))
    Assert-Retention ($path -ceq $official -or $path -ceq $shared) "Archive outside official destinations: $path"
    [pscustomobject]@{ path = $path; sha256 = $f.Sha; type = $f.Type }
    if ($IncludeMirrors) {
      $mirror = if ($path -ceq $official) { $shared } else { $official }
      if ((Test-Path -LiteralPath $mirror) -or (Test-Path -LiteralPath ($mirror + '.sha256'))) {
        $mirror = Get-RetentionPath $mirror
        [pscustomobject]@{ path = $mirror; sha256 = $f.Sha; type = 'mirror-' + $f.Type }
      }
    }
  }
}

function Confirm-RetentionPair($Release, $Files, [switch]$VerifyPayload) {
  foreach ($f in $Files) {
    Assert-Retention ((Get-RetentionSha $f.path) -ieq $f.sha256) "Retained archive SHA mismatch: $($f.path)"
    $side = Get-RetentionPath ($f.path + '.sha256')
    if (Test-Path -LiteralPath $side) {
      Assert-Retention (((Get-Content -Raw -LiteralPath $side).Trim() -split '\s+')[0] -ieq $f.sha256) "Bad retained SHA sidecar: $side"
    }
  }
  if (!$VerifyPayload) { return }
  $outer = [IO.Compression.ZipFile]::OpenRead($Files[0].path)
  try {
    $entries = @($outer.Entries | Where-Object { $_.FullName.Replace('\', '/') -ceq '_hotfix-payload/hotfix-package.zip' })
    Assert-Retention ($entries.Count -eq 1) 'Outer ZIP has no unique inner payload'
    $s = $entries[0].Open()
    try { Assert-Retention ((Get-FileHash -InputStream $s -Algorithm SHA256).Hash -ieq $Files[1].sha256) 'Outer ZIP payload differs from inner package' }
    finally { $s.Dispose() }
  } finally { $outer.Dispose() }
  $inner = [IO.Compression.ZipFile]::OpenRead($Files[1].path)
  try {
    $entries = @($inner.Entries | Where-Object { $_.FullName -ceq 'hotfix-manifest.json' })
    Assert-Retention ($entries.Count -eq 1 -and $entries[0].Length -lt 33554432) 'Inner ZIP has no unique bounded manifest'
    $s = $entries[0].Open()
    try { Assert-Retention ((Get-FileHash -InputStream $s -Algorithm SHA256).Hash -ieq $Release.Meta.manifestSha256) 'Manifest SHA differs' } finally { $s.Dispose() }
    $reader = [IO.StreamReader]::new($entries[0].Open())
    try { $manifest = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
    Assert-Retention ($manifest.packageId -ceq $Release.Meta.packageId) 'Manifest package ID differs'
  } finally { $inner.Dispose() }
}

function Assert-RetentionLatest($Current, $Rounds, $Ledger) {
  Assert-Retention (!$Ledger.pendingRelease -and !$Ledger.nextReleaseBlocked) 'Production ledger has unresolved work'
  $dispatch = Read-RetentionJson (Join-Path $Current.Dir 'production-dispatch.json')
  Assert-Retention ($dispatch.packageId -ceq $Current.Meta.packageId -and (Test-RetentionTrue $dispatch.ok) -and
    (Test-RetentionTrue $dispatch.dispatched) -and $dispatch.at) 'Current deployment dispatch not verified'
  $at = [DateTimeOffset]$dispatch.at
  foreach ($round in $Rounds) {
    if ($round.FullName -ceq $Current.Dir) { continue }
    foreach ($name in @('production-dispatch.json', 'dispatch-transport.json', 'production-verify.json', 'production-stage.json')) {
      $path = Join-Path $round.FullName $name
      if (!(Test-Path -LiteralPath $path)) { continue }
      $e = Read-RetentionJson $path
      # Older dispatch envelopes can lack dates; only an independently lower formal ID clears that ambiguity.
      $eid = if ($e.packageId) { $e.packageId } else { $e.result.packageId }
      $date = if ($e.at) { $e.at } else { $e.result.completedAt }
      if (!$eid -and !$date) {
        $metaPath = Join-Path $round.FullName 'release-metadata.json'
        if (Test-Path -LiteralPath $metaPath) { $eid = (Read-RetentionJson $metaPath).packageId }
        if (!$eid -and $name -in @('dispatch-transport.json', 'production-stage.json')) { continue }
      }
      Assert-Retention ((!$eid -or ((Test-RetentionId $eid) -and [string]::CompareOrdinal($eid, $Current.Meta.packageId) -lt 0)) -and
        ((!$date -and $eid) -or ($date -and [DateTimeOffset]$date -lt $at))) "Stale or competing production closeout: $($round.Name)/$name"
    }
  }
  foreach ($entry in @($Ledger.production, $Ledger.lastFullyConfirmedProduction)) {
    if ($entry.deploymentId) {
      Assert-Retention ((Test-RetentionId $entry.deploymentId) -and [string]::CompareOrdinal($entry.deploymentId, $Current.Meta.packageId) -le 0) 'Ledger refers to a newer or unknown production package'
    }
  }
}

function Invoke-RetentionNotice($Current, [switch]$Only) {
  $end = Join-Path $Current.Dir 'end-notice-proof.json'
  if (!(Test-Path -LiteralPath $end)) {
    Assert-Retention (!$Only) 'Cleanup retry requires an existing end-card readback'
    $notice = Join-Path $Current.Dir 'release-notice.cjs'
    Assert-Retention ((Test-RetentionSha $Current.Meta.noticeToolSha256) -and
      (Get-RetentionSha $notice) -ieq $Current.Meta.noticeToolSha256) 'End-card tool is not bound to the approved release'
    $mode = if (Test-Path -LiteralPath (Join-Path $Current.Dir 'end-notice-receipt.json')) { 'readback' } else { 'send' }
    Assert-Retention ($mode -eq 'readback' -or !(Test-Path -LiteralPath (Join-Path $Current.Dir 'end-notice-intent.json'))) 'Unresolved end-card intent; reconcile the original message before retry'
    $node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    & $node $notice end $mode | Out-Host
    Assert-Retention ($LASTEXITCODE -eq 0) 'End card did not send and read back successfully'
  }
  $proof = Read-RetentionJson $end
  $receipt = Read-RetentionJson (Join-Path $Current.Dir 'end-notice-receipt.json')
  Assert-Retention ((Test-RetentionTrue $proof.verified) -and $proof.packageId -ceq $Current.Meta.packageId -and
    $proof.phase -ceq 'end' -and $proof.messageId -cmatch '^om_[\w-]+$' -and
    $receipt.packageId -ceq $proof.packageId -and $receipt.phase -ceq 'end' -and
    $receipt.messageId -ceq $proof.messageId -and $receipt.cardSha256 -ieq $proof.cardSha256 -and
    (Test-RetentionSha $proof.cardSha256)) 'Missing or mismatched end-card readback'
}

function Invoke-ProductionHotfixCloseout([string]$Root, [string]$Acceptance, [switch]$Only) {
  $ErrorActionPreference = 'Stop'
  Assert-Retention ($Acceptance) 'Provide the exact production-acceptance.json path'
  if (![IO.Path]::IsPathRooted($Acceptance)) { $Acceptance = Join-Path $Root $Acceptance }
  $output = Get-RetentionPath (Join-Path $Root 'output')
  $accept = Get-RetentionPath $Acceptance
  $dir = [IO.Path]::GetDirectoryName($accept)
  Assert-Retention ([IO.Path]::GetDirectoryName($dir) -ceq $output -and [IO.Path]::GetFileName($accept) -ceq 'production-acceptance.json') 'Acceptance must be output/<round>/production-acceptance.json'
  $leases = @()
  try {
    foreach ($base in @($output, $Root)) {
      $lock = Get-RetentionPath (Join-Path $base '.nantong-full-runtime-hotfix-build.lock')
      $leases += [IO.File]::Open($lock, 'OpenOrCreate', 'ReadWrite', 'None')
      [void](Get-RetentionPath $lock)
    }
    $rounds = @(Get-ChildItem -LiteralPath $output -Directory -Force | Where-Object { !($_.Attributes -band [IO.FileAttributes]::ReparsePoint) })
    $current = [pscustomobject]@{ Dir = $dir; Meta = (Read-RetentionJson (Join-Path $dir 'release-metadata.json')) }
    Assert-Retention ((Test-RetentionId $current.Meta.packageId) -and $current.Meta.appRoot) 'Invalid project release metadata'
    $install = Get-RetentionInstall $current
    $acceptSha = Get-RetentionSha $accept
    $a = Read-RetentionJson $accept
    Assert-Retention ((Test-RetentionTrue $a.runningVerified) -and (Test-RetentionTrue $a.otherServicesUnchanged) -and (Test-RetentionTrue $a.configurationPreserved) -and
      (Test-RetentionBusiness $a) -and (Test-RetentionSha $current.Meta.archiveSha256) -and
      $a.packageId -ceq $current.Meta.packageId -and $a.archiveSha256 -ieq $current.Meta.archiveSha256 -and
      $a.productionVerificationSha256 -ieq (Get-RetentionSha (Join-Path $dir 'production-verify.json'))) 'Production business acceptance absent, failed or mismatched'
    Assert-RetentionLatest $current $rounds $null
    Invoke-RetentionNotice $current -Only:$Only
    $resultPath = Join-Path $dir 'cleanup-result.json'
    $attempt = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmssfff') + '-' + [guid]::NewGuid().ToString('N')
    $result = [ordered]@{ packageId = $current.Meta.packageId; attempt = $attempt; endReadback = $true; status = 'blocked'; releasedBytes = [long]0; deleted = @(); errors = @() }
    try {
      $ledgerPath = Join-Path $Root 'docs/engineering/production-release-state.json'
      $ledger = Read-RetentionJson $ledgerPath
      Assert-Retention ($ledger.application -ceq 'nantong-schedule' -and $ledger.production.applicationRoot -ieq $current.Meta.appRoot) 'Project or production root mismatch'
      Assert-RetentionLatest $current $rounds $ledger
      $index = @{}
      foreach ($round in $rounds) {
        $p = Join-Path $round.FullName 'release-metadata.json'
        if (!(Test-Path -LiteralPath $p)) { continue }
        $m = Read-RetentionJson $p
        if ($m.appRoot -ine $current.Meta.appRoot -or !(Test-RetentionId $m.packageId)) { continue }
        $index[$m.packageId] = @($index[$m.packageId] | Where-Object { $_ }) + [pscustomobject]@{ Dir = $round.FullName; Meta = $m }
      }
      Assert-Retention (@($index[$current.Meta.packageId]).Count -eq 1) 'Duplicate current release ID'
      $previous = Get-RetentionPredecessor $current $install $index
      $kept = @($current, $previous.Release)
      $keepFiles = @()
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      foreach ($release in $kept) {
        $files = @(Get-RetentionFiles $release $output)
        Confirm-RetentionPair $release $files -VerifyPayload
        $keepFiles += $files
      }
      $pins = @($ledger.production.deploymentId, $ledger.production.previousProduction, $ledger.lastFullyConfirmedProduction.deploymentId,
        $ledger.lastFullyConfirmedProduction.previousProduction, $ledger.artifactDelivery.deploymentId)
      $guard = Join-Path $output 'cleanup-protected.json'
      $protected = if (Test-Path -LiteralPath $guard) { Read-RetentionJson $guard }
      if ($protected) {
        Assert-Retention ($protected.schemaVersion -eq 1) 'Unsupported cleanup protection file'
        foreach ($id in @($protected.packageIds | Where-Object { $_ })) { Assert-Retention (Test-RetentionId $id) 'Invalid protected package ID'; $pins += $id }
      }
      $protectedPaths = @($protected.paths | Where-Object { $_ } | ForEach-Object {
        Assert-Retention ([IO.Path]::IsPathRooted($_)) 'Cleanup protected paths must be absolute'; [IO.Path]::GetFullPath($_).TrimEnd('\', '/')
      })
      # An unfinalized branch or an undispatched prepared candidate can still need its predecessor.
      foreach ($group in $index.Values) {
        foreach ($release in $group) {
          try { [void](Get-RetentionInstall $release) }
          catch { $pins += $release.Meta.baselineId }
        }
      }
      $targets = @()
      $skipped = @()
      $deferred = @()
      $seen = @($current.Meta.packageId, $previous.Release.Meta.packageId)
      for ($child = $previous; $child.Release.Meta.baselineId;) {
        try { $old = Get-RetentionPredecessor $child.Release $child.Install $index }
        catch { $skipped += @{ packageId = $child.Release.Meta.baselineId; reason = $_.Exception.Message }; break }
        $child = $old
        $id = $old.Release.Meta.packageId
        Assert-Retention ($seen -notcontains $id) 'Cyclic authenticated rollback chain'
        $seen += $id
        if ($pins -contains $id) { $skipped += @{ packageId = $id; reason = 'Active ledger, pending candidate, or protected reference' }; continue }
        try {
          $files = @(Get-RetentionFiles $old.Release $output -IncludeMirrors)
          foreach ($file in $files) {
            foreach ($path in @($file.path, ($file.path + '.sha256'))) {
              foreach ($pin in $protectedPaths) {
                Assert-Retention ($path -ine $pin -and !$path.StartsWith($pin + '\', [StringComparison]::OrdinalIgnoreCase)) "Protected path: $path"
              }
            }
          }
          # A positive install plus the successor's authenticated baseline proves old releases even if no old notice exists.
          $oldAcceptance = Join-Path $old.Release.Dir 'production-acceptance.json'
          if (Test-Path -LiteralPath $oldAcceptance) {
            $oa = Read-RetentionJson $oldAcceptance
            $hasBusinessResult = $oa.PSObject.Properties.Name -contains 'businessAcceptancePassed' -or
              $oa.PSObject.Properties.Name -contains 'compiledBusinessPassed' -or $oa.PSObject.Properties.Name -contains 'realApplicantAcceptanceComplete'
            Assert-Retention ($oa.packageId -ceq $id -and $oa.archiveSha256 -ieq $old.Release.Meta.archiveSha256 -and
              (Test-RetentionTrue $oa.runningVerified) -and (!$oa.PSObject.Properties['passed'] -or (Test-RetentionTrue $oa.passed)) -and
              (!$hasBusinessResult -or (Test-RetentionBusiness $oa))) 'Historic acceptance explicitly unsuccessful or mismatched'
          }
          $oldRows = @()
          foreach ($f in $files) {
            foreach ($path in @($f.path, ($f.path + '.sha256'))) {
              $path = Get-RetentionPath $path
              if (!(Test-Path -LiteralPath $path)) { continue }
              $item = Get-Item -LiteralPath $path -Force
              Assert-Retention (!$item.PSIsContainer) "Not a package file: $path"
              $hash = Get-RetentionSha $path -Exclusive
              $type = $f.type + '-zip'
              if ($path.EndsWith('.sha256')) {
                Assert-Retention ($item.Length -le 4096 -and ((Get-Content -Raw -LiteralPath $path).Trim() -split '\s+')[0] -ieq $f.sha256) "Sidecar SHA mismatch: $path"
                $type = 'sha256-sidecar'
              } else { Assert-Retention ($hash -ieq $f.sha256) "Historical archive SHA mismatch: $path" }
              $oldRows += [ordered]@{ path = $path; type = $type; bytes = $item.Length; packageId = $id; sha256 = $hash;
                reason = 'Finalized installed ancestor older than the verified rollback version'; referenceCheck = 'Canonical project archive; build leases held; no active pin' }
            }
          }
          $targets += $oldRows
        } catch {
          $item = @{ packageId = $id; reason = $_.Exception.Message }
          $skipped += $item
          if ($item.reason -notlike 'Protected path:*' -and $item.reason -notlike 'Historic acceptance explicitly*' -and
              $item.reason -notlike 'Archive outside official destinations:*' -and $item.reason -notlike 'Linked path:*') { $deferred += $item }
        }
      }
      $planPath = Join-Path $dir 'cleanup-plan.json'
      $plan = [ordered]@{ packageId = $current.Meta.packageId; rollbackPackageId = $previous.Release.Meta.packageId; attempt = $attempt;
        plannedAt = [DateTimeOffset]::UtcNow.ToString('o'); keep = $keepFiles; delete = $targets; skipped = $skipped }
      Save-RetentionJson $planPath $plan
      Save-RetentionJson (Join-Path $dir "cleanup-$attempt-plan.json") $plan
      $result.planSha256 = Get-RetentionSha $planPath
      $result.rollbackPackageId = $previous.Release.Meta.packageId
      $result.skipped = $skipped
      $result.deferred = $deferred
      # Recheck the freshest local deployment and reference inputs after hashing large packages.
      $ledgerSha = Get-RetentionSha $ledgerPath
      Assert-Retention ((ConvertTo-Json (Read-RetentionJson $ledgerPath) -Depth 80 -Compress) -ceq (ConvertTo-Json $ledger -Depth 80 -Compress)) 'Ledger changed during planning'
      $guardSha = if ($protected) { Get-RetentionSha $guard }
      Assert-Retention ((!$guardSha -and !(Test-Path -LiteralPath $guard)) -or ($guardSha -and
        (ConvertTo-Json (Read-RetentionJson $guard) -Depth 20 -Compress) -ceq (ConvertTo-Json $protected -Depth 20 -Compress))) 'Protected references changed during planning'
      Assert-RetentionLatest $current @(Get-ChildItem -LiteralPath $output -Directory -Force | Where-Object { !($_.Attributes -band [IO.FileAttributes]::ReparsePoint) }) $ledger
      Assert-Retention ((Get-RetentionSha $accept) -ieq $acceptSha -and
        (Get-RetentionSha (Join-Path $dir 'production-verify.json')) -ieq $a.productionVerificationSha256) 'Production acceptance or install proof changed during planning'
      [void](Get-RetentionPredecessor $current (Get-RetentionInstall $current) $index)
      $result.status = if ($deferred.Count) { 'partial' } else { 'completed' }
      foreach ($row in $targets) {
        try {
          Assert-Retention ((Get-RetentionSha $ledgerPath) -ieq $ledgerSha -and
            ((!$guardSha -and !(Test-Path -LiteralPath $guard)) -or ($guardSha -and (Get-RetentionSha $guard) -ieq $guardSha))) 'Reference changed before deletion'
          Assert-Retention ((Get-RetentionSha $row.path -Exclusive) -ieq $row.sha256) "File changed or is in use: $($row.path)"
          Remove-Item -LiteralPath (Get-RetentionPath $row.path) -ErrorAction Stop
          Assert-Retention (!(Test-Path -LiteralPath $row.path)) "Deletion not confirmed: $($row.path)"
          $result.releasedBytes += $row.bytes
          $result.deleted += $row.path
        } catch { $result.errors += $_.Exception.Message; $result.status = 'partial' }
      }
      if ($result.deleted.Count) {
        for ($i = 0; $i -lt $kept.Count; $i++) { Confirm-RetentionPair $kept[$i] @($keepFiles[($i * 2)], $keepFiles[($i * 2 + 1)]) }
      }
    } catch { $result.errors += $_.Exception.Message; if ($result.deleted.Count) { $result.status = 'partial' } else { $result.status = 'blocked' } }
    $result.finishedAt = [DateTimeOffset]::UtcNow.ToString('o')
    Save-RetentionJson (Join-Path $dir "cleanup-$attempt-result.json") $result
    Save-RetentionJson $resultPath $result
    [pscustomobject]$result
  } finally { foreach ($lease in $leases) { $lease.Dispose() } }
}

if ($MyInvocation.InvocationName -ne '.') {
  $ErrorActionPreference = 'Stop'
  $report = Invoke-ProductionHotfixCloseout (Get-RetentionPath (Join-Path $PSScriptRoot '..')) $AcceptancePath -Only:$CleanupOnly
  $report | ConvertTo-Json -Depth 12
  if ($report.status -ne 'completed') { exit 2 }
}
