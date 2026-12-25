import { buildTelephoneHref } from '../../client/src/pages/MonthlySchedule/personnel-contact-links';
import { directoryPhoneLinks } from '../../client/src/pages/EmergencyContacts/contact-numbers';

describe('personnel contact links', () => {
  it.each([
    ['199 5944-1925', 'tel:19959441925'],
    ['+86 (159) 5130-1358', 'tel:+8615951301358'],
    ['0513-12345678', 'tel:051312345678'],
  ])('normalizes a callable telephone number without changing its display value', (value, expected) => {
    expect(buildTelephoneHref(value)).toBe(expected);
  });

  it.each([
    '',
    '1234',
    'javascript:alert(1)',
    '19959441925#123',
    '++8615951301358',
  ])('rejects an unsafe or non-callable telephone value: %s', (value) => {
    expect(buildTelephoneHref(value)).toBeNull();
  });
});

describe('emergency directory phone links', () => {
  it('allows emergency short numbers only in the directory', () => {
    expect(directoryPhoneLinks('119')).toEqual([{ number: '119', href: 'tel:119' }]);
    expect(buildTelephoneHref('119')).toBeNull();
    expect(directoryPhoneLinks('123')).toEqual([{ number: '123', href: null }]);
  });

  it('provides separate dial targets for two mobile numbers in one field', () => {
    expect(directoryPhoneLinks('14000000001 14000000002')).toEqual([
      { number: '14000000001', href: 'tel:14000000001' },
      { number: '14000000002', href: 'tel:14000000002' },
    ]);
  });

  it('preserves spaces within a single formatted phone number', () => {
    expect(directoryPhoneLinks('+86 (140) 0000-0000')).toEqual([
      { number: '+86 (140) 0000-0000', href: 'tel:+8614000000000' },
    ]);
  });

  it('only builds safe telephone links and ignores empty placeholders', () => {
    expect(directoryPhoneLinks('暂无')).toEqual([]);
    expect(directoryPhoneLinks('0513-00000000、javascript:alert(1)')).toEqual([
      { number: '0513-00000000', href: 'tel:051300000000' },
      { number: 'javascript:alert(1)', href: null },
    ]);
  });
});
