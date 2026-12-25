import { hasContactValue } from '@shared/emergency-contacts';
import { buildTelephoneHref } from '../MonthlySchedule/personnel-contact-links';

const emergencyShortNumbers = new Set(['110', '119', '120', '122']);

export function directoryPhoneLinks(value: string) {
  if (!hasContactValue(value)) return [];

  const numbers = value.trim().split(/[，,、/；;\r\n]+/u).flatMap(part => {
    // Spaces can also format a single phone number. Only split complete numbers.
    const tokens = part.trim().split(/\s+/u);
    return tokens.every(token => emergencyShortNumbers.has(token) || /^(?:\+86)?1\d{10}$/u.test(token))
      ? tokens : [part.trim()];
  });

  return [...new Set(numbers)].filter(hasContactValue).map(number => ({
    number,
    href: emergencyShortNumbers.has(number) ? `tel:${number}` : buildTelephoneHref(number),
  }));
}
