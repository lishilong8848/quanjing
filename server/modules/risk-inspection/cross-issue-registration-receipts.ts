import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

interface RegistrationReceipt {
  fingerprint: string;
  detailId?: string;
  summaryId?: string;
  completed?: true;
}

const validRecordId = (value: unknown) => typeof value === 'string' && /^rec[a-z0-9_-]{1,125}$/iu.test(value);

/** One receipt per registration keeps retries independent of the size of the issue tables. */
export class CrossIssueRegistrationReceipts {
  private readonly directory = resolve(
    process.env.RISK_CROSS_ISSUE_REGISTRATION_DIR?.trim() || '.runtime/risk-cross-issue-registrations',
  );

  async read(token: string, fingerprint: string): Promise<RegistrationReceipt | undefined> {
    let receipt: RegistrationReceipt;
    try {
      receipt = JSON.parse(await readFile(join(this.directory, token + '.json'), 'utf8')) as RegistrationReceipt;
      if (!receipt || !/^[a-f0-9]{64}$/u.test(receipt.fingerprint) ||
        (receipt.detailId !== undefined && !validRecordId(receipt.detailId)) ||
        (receipt.summaryId !== undefined && (!receipt.detailId || !validRecordId(receipt.summaryId))) ||
        (receipt.completed !== undefined && (receipt.completed !== true || !receipt.summaryId))) {
        throw new Error('INVALID_CROSS_ISSUE_RECEIPT');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new ServiceUnavailableException('无法读取原登记回执，请稍后用原请求核对');
    }
    if (receipt.fingerprint !== fingerprint) throw new ConflictException('登记编号已用于其他内容，请核对原登记');
    return receipt;
  }

  async save(token: string, receipt: RegistrationReceipt): Promise<void> {
    const target = join(this.directory, token + '.json');
    const temporary = target + '.' + randomUUID() + '.tmp';
    try {
      await mkdir(this.directory, { recursive: true });
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(receipt), 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, target);
    } catch {
      throw new ServiceUnavailableException('无法保存登记回执，请稍后用原请求核对');
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }
}
