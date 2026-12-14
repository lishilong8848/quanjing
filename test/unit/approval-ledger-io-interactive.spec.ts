import { linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  INTERACTIVE_LEDGER_LIMIT, lockApprovalLedger, readApprovalLedger, readApprovalLedgerBytes, writeApprovalLedger,
} from '../../server/common/approval-ledger-io';

describe('interactive card admission uses the same locks and validation as background writes', () => {
  let root: string;
  let path: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'interactive-approval-'));
    path = join(root, 'state.json');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('does not skip invalid files or follow extra hard links', async () => {
    expect(await readApprovalLedger(path, 100, true, true)).toBeUndefined();
    await expect(readApprovalLedger(root, 100, true, true)).rejects.toThrow('台账文件无效');
    await writeApprovalLedger(path, Buffer.from('{"counter":1}'), true);
    await expect(readApprovalLedger(path, 2, true, true)).rejects.toThrow('台账文件无效');
    linkSync(path, join(root, 'other'));
    await expect(readApprovalLedger(path, 100, true, true)).rejects.toThrow('台账文件无效');
  });

  it.each([32, INTERACTIVE_LEDGER_LIMIT, INTERACTIVE_LEDGER_LIMIT + 1])('commits exactly %d bytes and leaves no work files', async size => {
    const payload = Buffer.alloc(size, 65);
    writeFileSync(path, 'older');
    await writeApprovalLedger(path, payload, true);
    expect((await readApprovalLedgerBytes(path, true)).equals(payload)).toBe(true);
    expect((await readApprovalLedger(path, size, true, true)) === payload.toString()).toBe(true);
    expect(readdirSync(root)).toEqual(['state.json']);
  });

  it('serializes both writers and never unlinks a replaced lock', async () => {
    const safe = (name: string) => expect(name.startsWith(root)).toBe(true);
    const release = await lockApprovalLedger(path, safe, true);
    expect(release).toBeDefined();
    expect(await lockApprovalLedger(path, safe)).toBeUndefined();
    await release!();
    const finish = await lockApprovalLedger(path, safe);
    expect(await lockApprovalLedger(path, safe, true)).toBeUndefined();
    await finish!();
    const last = await lockApprovalLedger(path, safe, true);
    writeFileSync(path, 'other writer');
    await last!();
    expect(readFileSync(path, 'utf8')).toBe('other writer');
  });
});
