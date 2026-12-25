import type { PublicationRecipientPerson } from './api';

export const PUBLICATION_PROCEDURE_TYPES = ['EOP', 'MOP', 'SOP'] as const;
type ProcedureType = typeof PUBLICATION_PROCEDURE_TYPES[number];
export type PublicationAudienceType = 'auto' | ProcedureType | 'other';

export interface PublicationAudience {
  type: PublicationAudienceType;
  additions: PublicationRecipientPerson[];
  exclusions: string[];
}

export const EMPTY_PUBLICATION_AUDIENCE: PublicationAudience = { type: 'auto', additions: [], exclusions: [] };

export function publicationProcedureTypes(type: PublicationAudienceType, files: readonly { name: string; code: string }[]): ProcedureType[] {
  if (type !== 'auto') return type === 'other' ? [] : [type];
  const documentTypes = files.map(({ name, code }) => {
    const match = (value: string) => /(?:^|[^A-Z0-9])(EOP|MOP|SOP)(?=$|[^A-Z0-9])/u.exec(value.normalize('NFKC').toUpperCase());
    return (match(code) ?? match(name))?.[1] as ProcedureType | undefined;
  });
  return documentTypes.every((value): value is ProcedureType => !!value) ? [...new Set(documentTypes)] : [];
}

export function publicationAudiencePeople(audience: PublicationAudience, usesProcedureDefaults: boolean,
  roster: readonly PublicationRecipientPerson[]): PublicationRecipientPerson[] {
  const people = new Map(audience.additions.map(person => [person.openId, person]));
  for (const person of roster) {
    if (people.has(person.openId) || (usesProcedureDefaults && /工程师|主管|经理/u.test(person.position))) {
      people.set(person.openId, person);
    }
  }
  for (const id of audience.exclusions) people.delete(id);
  return [...people.values()];
}

export function changePublicationAudiencePerson(audience: PublicationAudience, person: PublicationRecipientPerson,
  selected: boolean): PublicationAudience {
  return {
    ...audience,
    additions: selected ? [...audience.additions, person] : audience.additions.filter(item => item.openId !== person.openId),
    exclusions: selected ? audience.exclusions.filter(id => id !== person.openId) : [...new Set([...audience.exclusions, person.openId])],
  };
}
