import { BadRequestException } from '@nestjs/common';
import type { Page } from 'playwright-core';
import type { StocktakePhotoSource } from '../../../shared/inventory-stocktake.interface';

export interface StocktakePhotoStamp {
  month: string;
  building: string;
  itemName: string;
  sku: string;
  uploadedBy: string;
  uploadedAt: string;
  source: StocktakePhotoSource;
}

const sources: Record<StocktakePhotoSource, string> = {
  camera: '相机入口',
  album: '相册上传',
  paste: '粘贴上传',
  drop: '拖放上传',
};
const timeFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function stocktakeWatermarkLines(stamp: StocktakePhotoStamp): string[] {
  const clean = (s: string) => s.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 140);
  return [
    `重点抽盘　${clean(stamp.month)}　${clean(stamp.building)}　${sources[stamp.source]}`,
    `${clean(stamp.sku)}　${clean(stamp.itemName)}`.trim(),
    `上传人　${clean(stamp.uploadedBy)}`,
    `上传时间　${timeFormat.format(new Date(stamp.uploadedAt))}（北京时间）`,
  ];
}

/** Runs inside the already isolated browser context used for inventory images. */
export async function watermarkStocktakePhoto(page: Page, stamp: StocktakePhotoStamp) {
  const result = await page.evaluate(async lines => {
    const file = document.querySelector('input')?.files?.[0];
    if (!file) return null;
    const image = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null);
    if (!image) return null;
    try {
      if (!image.width || !image.height || image.width * image.height > 50_000_000) return null;
      const scale = Math.min(1, 1920 / Math.max(image.width, image.height));
      const width = Math.max(1, Math.round(image.width * scale));
      const height = Math.max(1, Math.round(image.height * scale));
      const canvas = document.createElement('canvas');
      // The footer preserves the item details even on a narrow or cropped source.
      canvas.width = Math.max(width, 480);
      const font = Math.max(16, Math.min(38, Math.round(canvas.width / 48)));
      const pad = Math.round(font * 0.8);
      const lineHeight = Math.ceil(font * 1.45);
      canvas.height = height + pad * 2 + lineHeight * lines.length;
      const draw = canvas.getContext('2d');
      if (!draw) throw new Error('image canvas unavailable');
      draw.fillStyle = '#f1f5f9';
      draw.fillRect(0, 0, canvas.width, height);
      draw.imageSmoothingQuality = 'high';
      draw.drawImage(image, Math.floor((canvas.width - width) / 2), 0, width, height);
      draw.fillStyle = '#15283c';
      draw.fillRect(0, height, canvas.width, canvas.height - height);
      draw.font = `600 ${font}px "Microsoft YaHei", sans-serif`;
      draw.textBaseline = 'middle';
      const title = '重点抽盘核验';
      const badgeHeight = Math.min(height, lineHeight + pad);
      draw.fillStyle = 'rgba(15, 42, 69, 0.82)';
      draw.fillRect(0, height - badgeHeight, Math.ceil(draw.measureText(title).width) + pad * 2, badgeHeight);
      draw.fillStyle = 'white';
      if (badgeHeight >= font) draw.fillText(title, pad, height - badgeHeight / 2);
      draw.font = `${font}px "Microsoft YaHei", sans-serif`;
      lines.forEach((line, i) => {
        const maxWidth = canvas.width - pad * 2;
        let visible = line;
        if (draw.measureText(line).width > maxWidth) {
          while (visible && draw.measureText(visible + '…').width > maxWidth) visible = visible.slice(0, -1);
          visible += '…';
        }
        draw.fillText(visible, pad, height + pad + (i + 0.5) * lineHeight);
      });
      const thumb = document.createElement('canvas');
      const thumbScale = Math.min(1, 240 / Math.max(canvas.width, canvas.height));
      thumb.width = Math.max(1, Math.round(canvas.width * thumbScale));
      thumb.height = Math.max(1, Math.round(canvas.height * thumbScale));
      const preview = thumb.getContext('2d');
      if (!preview) throw new Error('thumbnail canvas unavailable');
      preview.imageSmoothingQuality = 'high';
      preview.drawImage(canvas, 0, 0, thumb.width, thumb.height);
      return { original: canvas.toDataURL('image/jpeg', 0.90), thumbnail: thumb.toDataURL('image/jpeg', 0.78) };
    } finally {
      image.close();
    }
  }, stocktakeWatermarkLines(stamp));
  if (!result) throw new BadRequestException('照片内容无法解码，请重新选择 JPEG、PNG 或 WebP 图片');
  const decode = (data: string, maxBytes: number) => {
    const prefix = 'data:image/jpeg;base64,';
    if (!data.startsWith(prefix)) throw new Error('unexpected inventory image encoding');
    const bytes = Buffer.from(data.slice(prefix.length), 'base64');
    if (bytes.length > maxBytes || bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) throw new Error('invalid inventory image output');
    return bytes;
  };
  return { original: decode(result.original, 8 * 1024 * 1024), thumbnail: decode(result.thumbnail, 128 * 1024) };
}
