import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = process.cwd();

function source(relativePath: string): string {
  return readFileSync(resolve(ROOT, relativePath), 'utf8');
}

function powerShellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

describe('inventory outbound approval release safety', () => {
  it('ships the outbound approval schema gate in the runnable migration package', () => {
    const script = source('scripts/create-migration-package.ps1');

    expect(script).toContain(
      "Join-Path $repoRoot 'scripts/ensure-inventory-outbound-approval-fields.mjs'",
    );
    expect(script).toContain(
      "Join-Path $stageDir 'scripts/ensure-inventory-outbound-approval-fields.mjs'",
    );
    expect(script).toContain("Join-Path $repoRoot 'deploy/start.ps1'");
    expect(script).toContain("Join-Path $stageDir 'start.ps1'");
  });

  it('ships and atomically rolls back every root file required by the schema gate', () => {
    const script = source(
      'scripts/create-safe-full-runtime-hotfix-package.ps1',
    );

    expect(script).toContain('$releaseFileSources = [ordered]@{');
    for (const mapping of [
      "'package.json' = 'package.json'",
      "'package-lock.json' = 'package-lock.json'",
      "'start.ps1' = 'deploy/start.ps1'",
      "'start.cmd' = 'deploy/start.cmd'",
      "'scripts/run-with-env.mjs' = 'scripts/run-with-env.mjs'",
      "'scripts/ensure-inventory-outbound-approval-fields.mjs' = 'scripts/ensure-inventory-outbound-approval-fields.mjs'",
    ]) {
      expect(script).toContain(mapping);
    }
    expect(script).toContain("Join-Path $stageRoot 'release-root'");
    expect(script).toContain('releaseFiles = $releaseFiles');
    expect(script).toContain('Assert-ExactReleaseFileSet');
    expect(script).toContain('Switch-ReleaseFiles');
    expect(script).toContain('Restore-ReleaseFiles');
    expect(script).toContain('@($manifest.releaseFiles)');
  });

  it('fingerprints the actual deployed launchers instead of repository-only wrappers', () => {
    const script = source(
      'scripts/create-safe-full-runtime-hotfix-package.ps1',
    );

    expect(script).toContain('[string]$BaselineRoot');
    expect(script).toContain('$baseFileSources = [ordered]@{');
    expect(script).toContain("'start.ps1' = 'deploy/start.ps1'");
    expect(script).toContain("'start.cmd' = 'deploy/start.cmd'");
    expect(script).toContain(
      '$sourcePath = Join-Path $cleanBuildSnapshotRoot $baseFileSources[$relativePath]',
    );
    expect(script).toContain('sha256 = (Get-FileHash -LiteralPath (Join-Path $baselineRootPath $relativePath) -Algorithm SHA256).Hash.ToLowerInvariant()');
    expect(script).not.toContain(
      "$baseFiles = @('package.json', 'package-lock.json', 'start.ps1', 'start.cmd')",
    );
  });

  it('restores replaced and newly added root payload files after a failed switch', () => {
    const packageSource = source(
      'scripts/create-safe-full-runtime-hotfix-package.ps1',
    );
    const installerMatch = packageSource.match(
      /\$installer = @'\r?\n([\s\S]*?)\r?\n'@\r?\nSet-Content -LiteralPath \(Join-Path \$stageRoot 'INSTALL-HOTFIX\.ps1'\)/u,
    );
    expect(installerMatch).not.toBeNull();

    const directory = mkdtempSync(join(tmpdir(), 'outbound-release-root-'));
    const installerPath = join(directory, 'installer.ps1');
    const appRoot = join(directory, 'app');
    const stagedRoot = join(directory, 'staged');
    const backupRoot = join(directory, 'backup');
    const packageRoot = join(directory, 'package');
    mkdirSync(join(appRoot, 'scripts'), { recursive: true });
    mkdirSync(join(stagedRoot, 'scripts'), { recursive: true });
    mkdirSync(join(packageRoot, 'release-root', 'scripts'), { recursive: true });
    writeFileSync(join(appRoot, 'start.ps1'), 'old-start', 'utf8');
    const migration = 'scripts/ensure-inventory-outbound-approval-fields.mjs';
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const releaseFiles = [
      ['start.ps1', 'new-start'], [migration, 'new-migration'], ['scripts/omitted.mjs', 'third-file'],
    ].map(([targetPath, body], i) => {
      const path = `release-root/${targetPath}`;
      writeFileSync(join(packageRoot, path), body);
      // A missing staging entry fails the switch after a replacement and a new file have both been installed.
      if (i < 2) writeFileSync(join(stagedRoot, targetPath), body);
      return { path, targetPath, size: Buffer.byteLength(body), sha256: hash(body) };
    });
    writeFileSync(join(directory,'manifest.json'),JSON.stringify({releaseFiles}));
    writeFileSync(join(directory,'transaction.json'),JSON.stringify({
      transactionId: '79801828-be3c-4cd2-af08-dad8492de162',
      releaseFiles: releaseFiles.map(entry => ({
        targetPath: entry.targetPath, candidateSha256: entry.sha256,
        baselineExisted: entry.targetPath === 'start.ps1',
        baselineSha256: entry.targetPath === 'start.ps1' ? hash('old-start') : '',
      })),
    }));
    writeFileSync(installerPath, installerMatch![1], 'utf8');

    const harness = [
      "$ErrorActionPreference = 'Stop'",
      "$env:PSModulePath = Join-Path $PSHome 'Modules'",
      `$sourcePath = ${powerShellLiteral(installerPath)}`,
      '$tokens = $null',
      '$parseErrors = $null',
      '$ast = [System.Management.Automation.Language.Parser]::ParseFile($sourcePath, [ref]$tokens, [ref]$parseErrors)',
      "if ($parseErrors.Count -gt 0) { throw 'installer parse failed' }",
      '$definitions = $ast.EndBlock.Statements | Where-Object { $_ -is [System.Management.Automation.Language.FunctionDefinitionAst] }',
      'foreach ($definition in $definitions) { Invoke-Expression $definition.Extent.Text }',
      `$root = ${powerShellLiteral(appRoot)}`,
      `$staged = ${powerShellLiteral(stagedRoot)}`,
      `$backup = ${powerShellLiteral(backupRoot)}`,
      `$manifest = Get-Content -Raw -LiteralPath ${powerShellLiteral(join(directory,'manifest.json'))} | ConvertFrom-Json`,
      `$transaction = Get-Content -Raw -LiteralPath ${powerShellLiteral(join(directory,'transaction.json'))} | ConvertFrom-Json`,
      `$handles = @(Open-VerifiedIntegrityHandles -Root ${powerShellLiteral(packageRoot)} -Entries $manifest.releaseFiles)`,
      "$state = New-Object 'System.Collections.Generic.List[object]'",
      'try {',
      '  Switch-ReleaseFiles -Root $root -StagedRoot $staged -BackupRoot $backup -Manifest $manifest -Transaction $transaction -State $state -IntegrityHandles $handles',
      "  throw 'expected the omitted stage file to fail'",
      "} catch { if ($_.Exception.Message -cne 'Staged release file is missing: scripts/omitted.mjs') { throw } } finally { Close-IntegrityHandles -Handles $handles }",
      "if ((Get-Content -LiteralPath (Join-Path $root 'start.ps1') -Raw) -ne 'new-start') { throw 'replacement was not installed' }",
      "if (!(Test-Path -LiteralPath (Join-Path $root 'scripts/ensure-inventory-outbound-approval-fields.mjs'))) { throw 'new migration was not installed' }",
      'Restore-ReleaseFilesFromTransaction -Root $root -Transaction $transaction -BackupRoot $backup',
      "if ((Get-Content -LiteralPath (Join-Path $root 'start.ps1') -Raw) -ne 'old-start') { throw 'old launcher was not restored' }",
      "if (Test-Path -LiteralPath (Join-Path $root 'scripts/ensure-inventory-outbound-approval-fields.mjs')) { throw 'new-only migration remained after rollback' }",
      "$failed = Join-Path (Join-Path $root '.hotfix-recovery-artifacts') $transaction.transactionId",
      `$failedMigration = Join-Path $failed ('release-new-' + (Get-TextSha256 -Text '${migration}'))`,
      `if (!(Test-FileHashEquals -Path $failedMigration -ExpectedHash '${hash('new-migration')}')) { throw 'failed migration was not quarantined intact' }`,
      `if (!(Test-FileHashEquals -Path (Join-Path $root 'start.ps1') -ExpectedHash '${hash('old-start')}')) { throw 'original launcher hash changed' }`,
      "Write-Output 'RESULT_OK'",
    ].join('\r\n');

    try {
      const completed = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-EncodedCommand',
          Buffer.from(harness, 'utf16le').toString('base64'),
        ],
        { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
      );
      expect(completed.error).toBeUndefined();
      if (completed.status !== 0) {
        throw new Error(
          `PowerShell root rollback harness failed (${completed.status}):\n${completed.stdout}\n${completed.stderr}`,
        );
      }
      expect(completed.stdout).toContain('RESULT_OK');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['start.ps1', 'deploy/start.ps1'])(
    '%s treats configured outbound approval as a callback workflow',
    (launcher) => {
      const script = source(launcher);
      const workflowStart = script.indexOf(
        'function Test-CardCallbackWorkflowEnabled',
      );
      const workflowEnd = script.indexOf(
        'function Test-LeaveWorkflowEnabled',
        workflowStart,
      );
      const workflowBlock = script.slice(workflowStart, workflowEnd);

      expect(script).toContain(
        'function Test-InventoryOutboundApprovalWorkflowEnabled',
      );
      for (const name of [
        'FEISHU_APP_ID',
        'FEISHU_APP_SECRET',
        'FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID',
        'FEISHU_WAREHOUSE_APP_TOKEN',
        'FEISHU_WAREHOUSE_SOURCE_URL',
      ]) {
        expect(script).toContain(`'${name}'`);
      }
      expect(workflowBlock).toContain(
        'Test-InventoryOutboundApprovalWorkflowEnabled',
      );
    },
  );

  it.each(['start.ps1', 'deploy/start.ps1'])(
    '%s detects outbound approval only when all required configuration is present',
    (launcher) => {
      const launcherPath = resolve(ROOT, launcher);
      const harness = [
        "$ErrorActionPreference = 'Stop'",
        `$sourcePath = ${powerShellLiteral(launcherPath)}`,
        '$tokens = $null',
        '$parseErrors = $null',
        '$ast = [System.Management.Automation.Language.Parser]::ParseFile($sourcePath, [ref]$tokens, [ref]$parseErrors)',
        "if ($parseErrors.Count -gt 0) { throw 'launcher parse failed' }",
        "$names = @('Get-DotEnvValue', 'Test-ConfiguredValuePresent', 'Test-InventoryOutboundApprovalWorkflowEnabled')",
        '$definitions = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $names -contains $node.Name }, $true)',
        "if ($definitions.Count -ne $names.Count) { throw 'required function missing' }",
        'foreach ($definition in $definitions) { Invoke-Expression $definition.Extent.Text }',
        "$keys = @('FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID', 'FEISHU_WAREHOUSE_APP_TOKEN', 'FEISHU_WAREHOUSE_SOURCE_URL')",
        'foreach ($key in $keys) { [Environment]::SetEnvironmentVariable($key, $null, [EnvironmentVariableTarget]::Process) }',
        '$envPath = [System.IO.Path]::GetTempFileName()',
        '$envLocalPath = [System.IO.Path]::GetTempFileName()',
        'try {',
        "  @('FEISHU_APP_ID=cli_test', 'FEISHU_APP_SECRET=redacted', 'FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID=tbl_outbound', 'FEISHU_WAREHOUSE_APP_TOKEN=app_token') | Set-Content -LiteralPath $envPath -Encoding UTF8",
        "  Set-Content -LiteralPath $envLocalPath -Value '' -Encoding UTF8",
        "  if (!(Test-InventoryOutboundApprovalWorkflowEnabled -EnvPath $envPath -EnvLocalPath $envLocalPath)) { throw 'complete config was not enabled' }",
        "  @('FEISHU_APP_ID=cli_test', 'FEISHU_APP_SECRET=redacted', 'FEISHU_WAREHOUSE_APP_TOKEN=app_token') | Set-Content -LiteralPath $envPath -Encoding UTF8",
        "  if (Test-InventoryOutboundApprovalWorkflowEnabled -EnvPath $envPath -EnvLocalPath $envLocalPath) { throw 'missing outbound table was enabled' }",
        "  Write-Output 'RESULT_OK'",
        '} finally {',
        '  Remove-Item -LiteralPath $envPath, $envLocalPath -Force -ErrorAction SilentlyContinue',
        '}',
      ].join('\r\n');

      const completed = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-EncodedCommand',
          Buffer.from(harness, 'utf16le').toString('base64'),
        ],
        { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
      );

      expect(completed.error).toBeUndefined();
      expect(completed.status).toBe(0);
      expect(completed.stdout).toContain('RESULT_OK');
    },
  );

  it('keeps the watchdog callback probe aligned with outbound approval startup', () => {
    const script = source('deploy/watchdog.ps1');
    const workflowStart = script.indexOf(
      'function Test-CardCallbackWorkflowEnabled',
    );
    const workflowEnd = script.indexOf(
      'function Test-CardCallbackConsumerEnabled',
      workflowStart,
    );
    const workflowBlock = script.slice(workflowStart, workflowEnd);

    expect(script).toContain(
      'function Test-InventoryOutboundApprovalWorkflowEnabled',
    );
    expect(workflowBlock).toContain(
      'Test-InventoryOutboundApprovalWorkflowEnabled',
    );
  });
});
