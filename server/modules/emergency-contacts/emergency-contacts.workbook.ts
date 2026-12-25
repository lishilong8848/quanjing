import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { directoryGroups, type EmergencyContact, type EmergencyDirectorySnapshot } from '../../../shared/emergency-contacts';

// The supplied workbook is kept as a blank template (cover, headers, styles and print settings).
const TEMPLATE_PATH = join(__dirname, 'assets', 'directory-template.xlsx');
const HEADER_MERGES = ['B2:G2', 'C3:D3', 'E3:G3', ...Array.from('BCDEFG', column => `${column}4:${column}5`)];

function xmlText(value: string): string {
  return value.replace(/_(?=x[\da-f]{4}_)/giu, '_x005F_')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gu, '')
    .replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;').replace(/'/gu, '&apos;').replace(/\r/gu, '&#13;');
}

function cell(column: string, row: number, style: number, value = ''): string {
  const address = `${column}${row}`;
  // Explicit text cells preserve leading zeroes and prevent Excel from interpreting names or phone numbers as formulas.
  return value
    ? `<c r="${address}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xmlText(value)}</t></is></c>`
    : `<c r="${address}" s="${style}"/>`;
}

function sheetRow(row: number, values: readonly string[], style: number): string {
  return `<row r="${row}" ht="18" customHeight="1" spans="1:7">${values.map((value, index) => cell(String.fromCharCode(66 + index), row, style, value)).join('')}</row>`;
}

function mergeRoles(contacts: EmergencyContact[], firstRow: number, merges: string[]): Set<number> {
  const covered = new Set<number>();
  let start = 0;
  while (start < contacts.length) {
    const first = contacts[start];
    let end = start + 1;
    while (end < contacts.length && first.role && contacts[end].role === first.role) end += 1;
    if (end - start > 1) {
      merges.push(`B${firstRow + start}:B${firstRow + end - 1}`);
      for (let index = start + 1; index < end; index += 1) covered.add(index);
    }
    start = end;
  }
  return covered;
}

export function buildEmergencyContactsWorkbook(directory: EmergencyDirectorySnapshot, template = readFileSync(TEMPLATE_PATH)): Buffer {
  const files = unzipSync(template);
  const sheetName = 'xl/worksheets/sheet2.xml';
  const workbookName = 'xl/workbook.xml';
  let sheet = strFromU8(files[sheetName]);
  const header = sheet.match(/<sheetData>([\s\S]*?)<\/sheetData>/u)?.[1];
  if (!header || !/<c r="C3"\s/u.test(header) || !/<c r="E3"\s/u.test(header)) throw new Error('应急通讯录 Excel 模板格式不正确');
  const headerWithMetadata = header
    .replace(/<c r="C3"[^>]*>[\s\S]*?<\/c>/u, cell('C', 3, 6, directory.month))
    .replace(/<c r="E3"[^>]*>[\s\S]*?<\/c>/u, cell('E', 3, 5, `更新人：${directory.updater}`));
  const merges = [...HEADER_MERGES];
  const rows: string[] = [];
  let row = 6;
  const roleOrder = new Map(directory.roles.map((role, index) => [role, index]));
  for (const group of directoryGroups(directory.groups, directory.contacts)) {
    merges.push(`B${row}:G${row}`);
    rows.push(sheetRow(row++, [group.name, '', '', '', '', ''], 8));
    // Preserve Base row order among peers with the same role and keep the template's contiguous role sections.
    const contacts = [...group.contacts].sort((a, b) => (roleOrder.get(a.role) ?? roleOrder.size) - (roleOrder.get(b.role) ?? roleOrder.size));
    const mergedRoles = mergeRoles(contacts, row, merges);
    contacts.forEach((contact, index) => {
      rows.push(sheetRow(row++, [
        mergedRoles.has(index) ? '' : contact.role,
        contact.position,
        contact.name, contact.phone, contact.backupName, contact.backupPhone,
      ], 10));
    });
  }
  const lastRow = row - 1;
  sheet = sheet
    .replace(/<sheetData>[\s\S]*?<\/sheetData>/u, () => `<sheetData>${headerWithMetadata}${rows.join('')}</sheetData>`)
    .replace(/<dimension ref="[^"]+"/u, `<dimension ref="A1:G${lastRow}"`)
    .replace(/<mergeCells\b[^>]*>[\s\S]*?<\/mergeCells>/u, () => `<mergeCells count="${merges.length}">${merges.map(range => `<mergeCell ref="${range}"/>`).join('')}</mergeCells>`);
  const workbook = strFromU8(files[workbookName]).replace(
    /(<definedName name="_xlnm.Print_Area" localSheetId="1">[^<]*?\$G\$)\d+/u,
    (_, prefix: string) => `${prefix}${lastRow}`,
  );
  files[sheetName] = strToU8(sheet);
  files[workbookName] = strToU8(workbook);
  const sharedStrings = 'xl/sharedStrings.xml';
  files[sharedStrings] = strToU8(strFromU8(files[sharedStrings]).replace(/\bcount="(\d+)"/u, (_, count: string) => `count="${Number(count) - 2}"`));
  return Buffer.from(zipSync(files, { level: 6 }));
}
