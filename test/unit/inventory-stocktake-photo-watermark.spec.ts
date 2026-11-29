import { chromium } from 'playwright-core';
import { InventoryInboundPhotoService } from '../../server/modules/inventory-management/inventory-inbound-photo.service';
import { stocktakeWatermarkLines, type StocktakePhotoStamp } from '../../server/modules/inventory-management/inventory-stocktake-photo-watermark';

const stamp: StocktakePhotoStamp = {
  month: '2026-11', building: 'C楼', itemName: '防水门', sku: 'C3026', uploadedBy: '测试员',
  uploadedAt: '2026-11-25T16:02:03.000Z', source: 'album',
};

describe('重点抽盘照片水印', () => {
  it('uses the server receipt time in Beijing and labels each acquisition channel', () => {
    expect(stocktakeWatermarkLines(stamp)).toEqual([
      '重点抽盘　2026-11　C楼　相册上传', 'C3026　防水门', '上传人　测试员',
      '上传时间　2026-11-26 00:02:03（北京时间）',
    ]);
    for (const [source, label] of [['camera', '相机入口'], ['paste', '粘贴上传'], ['drop', '拖放上传']] as const) {
      expect(stocktakeWatermarkLines({ ...stamp, source })[0]).toContain(label);
    }
  });

  it('rejects incompatible files and excessive pixel counts before starting the decoder', async () => {
    const service = new InventoryInboundPhotoService({} as never, {} as never);
    const png = Buffer.alloc(32);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
    png.write('IHDR', 12);
    png.writeUInt32BE(10000, 16);
    png.writeUInt32BE(10000, 20);
    await expect(service.renderStocktakePhoto({ buffer: png, mimetype: 'image/png' }, stamp)).rejects.toThrow('5000 万像素');
    await expect(service.renderStocktakePhoto({ buffer: png, mimetype: 'image/jpeg' }, stamp)).rejects.toThrow('核验照片需为');
    await expect(service.renderStocktakePhoto({ buffer: Buffer.from('not an image'), mimetype: 'image/jpeg' }, stamp)).rejects.toThrow('核验照片需为');
  });

  const browserPath = process.env.NANTONG_TEST_LEDGER_THUMBNAIL_BROWSER;
  (browserPath ? it : it.skip)('rotates a real phone JPEG and persists readable stamped pixels in both JPEG sizes', async () => {
    const service = new InventoryInboundPhotoService({} as never, {} as never);
    const browser = await chromium.launch({ executablePath: browserPath, chromiumSandbox: true });
    try {
      const page = await browser.newPage({ offline: true });
      const base64 = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 620;
        canvas.height = 360;
        const draw = canvas.getContext('2d')!;
        draw.fillStyle = 'orange';
        draw.fillRect(0, 0, 620, 360);
        return canvas.toDataURL('image/jpeg').split(',')[1];
      });
      const jpeg = Buffer.from(base64, 'base64');
      const orientation6 = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000', 'hex');
      const source = { buffer: Buffer.concat([jpeg.subarray(0, 2), orientation6, jpeg.subarray(2)]), mimetype: 'image/jpeg' };
      const { original, thumbnail } = await service.renderStocktakePhoto(source, stamp);
      const inspect = async (bytes: Buffer) => page.evaluate(async data => {
        const blob = await (await fetch('data:image/jpeg;base64,' + data)).blob();
        const image = await createImageBitmap(blob);
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const draw = canvas.getContext('2d')!;
        draw.drawImage(image, 0, 0);
        const pixels = draw.getImageData(0, Math.floor(image.height * 0.90), image.width, 1).data;
        let dark = 0;
        for (let i = 0; i < pixels.length; i += 4) if (pixels[i] < 50 && pixels[i + 1] < 70) dark++;
        return { width: image.width, height: image.height, dark };
      }, bytes.toString('base64'));
      const full = await inspect(original);
      expect(full.width).toBe(480);
      expect(full.height).toBeGreaterThan(620);
      expect(full.dark).toBeGreaterThan(full.width / 2);
      const thumb = await inspect(thumbnail);
      expect(thumb.height).toBe(240);
      expect(thumb.dark).toBeGreaterThan(thumb.width / 2);
      const other = await service.renderStocktakePhoto(source, { ...stamp, uploadedBy: '另一位核验员' });
      expect(other.original.equals(original)).toBe(false);
      expect(other.thumbnail.equals(thumbnail)).toBe(false);
    } finally {
      await Promise.all([service.onModuleDestroy(), browser.close()]);
    }
  }, 40000);
});
