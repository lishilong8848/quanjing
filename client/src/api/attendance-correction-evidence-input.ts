export const CORRECTION_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const CORRECTION_IMAGE_LIMIT = 5 * 1024 * 1024;
export const CORRECTION_IMAGE_COUNT = 3;

export interface SelectedImage {
  file: File;
  key: string;
  evidenceId?: string;
}

export function clipboardImages(data: Pick<DataTransfer, 'files' | 'items'>): File[] {
  const files = Array.from(data.files);
  return (files.length ? files : Array.from(data.items).flatMap((item) => {
    const file = item.kind === 'file' ? item.getAsFile() : null;
    return file ? [file] : [];
  })).filter((file) => file.type.startsWith('image/'));
}

export function mergeCorrectionImages(current: SelectedImage[], files: File[]) {
  const images = [...current];
  let invalidType = false;
  let invalidSize = false;
  let full = false;
  for (const file of files) {
    if (!CORRECTION_IMAGE_TYPES.includes(file.type)) {
      invalidType = true;
      continue;
    }
    if (!file.size || file.size > CORRECTION_IMAGE_LIMIT) {
      invalidSize = true;
      continue;
    }
    const key = JSON.stringify([file.name, file.type, file.size, file.lastModified]);
    if (images.some((item) => item.key === key)) continue;
    if (images.length >= CORRECTION_IMAGE_COUNT) {
      full = true;
      continue;
    }
    images.push({ key, file });
  }
  const error = [
    invalidType && '只支持 JPG、PNG 或 WebP 图片，其他格式请转换后再上传。',
    invalidSize && '图片不能为空，且每张不得超过 5 MB。',
    full && `最多添加 ${CORRECTION_IMAGE_COUNT} 张图片。`,
  ].filter(Boolean).join(' ');
  return { images, error };
}
