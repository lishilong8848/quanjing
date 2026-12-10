import {
  clipboardImages,
  CORRECTION_IMAGE_LIMIT,
  mergeCorrectionImages,
} from '../../client/src/api/attendance-correction-evidence-input';

const image = (name: string) => new File(['example'], name, { type: 'image/png', lastModified: 1 });

describe('补卡举证图片输入', () => {
  it('对三种图片入口使用同一套校验，混合选择时保留合法图片', () => {
    const usable = image('paste.png');
    const { images, error } = mergeCorrectionImages([], [
      new File([], 'empty.png', { type: 'image/png' }),
      new File(['photo'], 'mobile.heic', { type: 'image/heic' }),
      new File([new Uint8Array(CORRECTION_IMAGE_LIMIT + 1)], 'large.png', { type: 'image/png' }),
      usable,
    ]);
    expect(images.map(({ file }) => file)).toEqual([usable]);
    expect(error).toContain('只支持 JPG、PNG 或 WebP');
    expect(error).toContain('5 MB');
  });

  it('保持已上传引用，忽略重复的本地文件，并允许移除后补选到三张', () => {
    const first = mergeCorrectionImages([], [image('a.png'), image('b.png')]).images;
    first[0].evidenceId = 'evidence-from-first-attempt';
    const next = mergeCorrectionImages(first, [image('a.png'), image('c.png'), image('d.png')]);
    expect(next.images.map(({ file }) => file.name)).toEqual(['a.png', 'b.png', 'c.png']);
    expect(next.images[0].evidenceId).toBe('evidence-from-first-attempt');
    expect(next.error).toContain('最多添加 3 张');
    const final = mergeCorrectionImages(next.images.slice(1), [image('d.png')]);
    expect(final.images.map(({ file }) => file.name)).toEqual(['b.png', 'c.png', 'd.png']);
    expect(final.error).toBe('');
  });

  it('兼容剪贴板文件和项目入口，普通文本仍走原生粘贴', () => {
    const png = image('clipboard.png');
    const fileItem = { kind: 'file', getAsFile: () => png };
    const stringItem = { kind: 'string', getAsFile: () => null };
    const list = (files: File[], items: object[]) => ({
      files: files as unknown as FileList,
      items: items as unknown as DataTransferItemList,
    });
    expect(clipboardImages(list([png], [fileItem]))).toEqual([png]);
    expect(clipboardImages(list([], [stringItem, fileItem]))).toEqual([png]);
    expect(clipboardImages(list([], [stringItem]))).toEqual([]);
  });
});
