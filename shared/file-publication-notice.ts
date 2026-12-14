export const FILE_PUBLICATION_NATURE = {
  new: { label: '新增', color: 'red' },
  update: { label: '更新', color: 'green' },
} as const;

export const FILE_PUBLICATION_CODE_LIMIT = 180;
export const FILE_PUBLICATION_VERSION_LIMIT = 80;

export interface FilePublicationNotice {
  nature: keyof typeof FILE_PUBLICATION_NATURE;
  version?: string;
  code?: string;
}
