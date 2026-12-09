import { HttpService } from '@nestjs/axios';
import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { getTenantAccessToken } from '../../common/feishu/bitable-direct-read';

const BASE = 'https://open.feishu.cn/open-apis/im/v1/messages';
export const MAX_CORRECTION_IMAGE = 5 * 1024 * 1024;

@Injectable()
export class AttendanceCorrectionFeishu {
  constructor(private readonly http: HttpService) {}
  private async options() {
    const token = await getTenantAccessToken(this.http, undefined, { requestTimeoutMs: () => 4_000 });
    return { headers: { Authorization: `Bearer ${token}` }, timeout: 6_000, maxRedirects: 0 };
  }
  async send(openId: string, card: Record<string, unknown>, uuid: string) {
    return this.sendMessage(openId, 'interactive', card, uuid);
  }
  async sendText(openId: string, text: string, uuid: string) {
    return this.sendMessage(openId, 'text', { text }, uuid);
  }
  private async sendMessage(openId: string, type: 'interactive' | 'text', body: Record<string, unknown>, uuid: string) {
    const res = await this.http.axiosRef.post(`${BASE}?receive_id_type=open_id`, {
      receive_id: openId, msg_type: type, content: JSON.stringify(body), uuid,
    }, await this.options());
    const id = res.data?.data?.message_id;
    if (res.data?.code !== 0 || typeof id !== 'string' || !/^om_[\w-]+$/u.test(id)) throw new ServiceUnavailableException('飞书补卡卡片投递待确认');
    return id;
  }
  async patch(messageId: string, card: Record<string, unknown>) {
    const res = await this.http.axiosRef.patch(`${BASE}/${encodeURIComponent(messageId)}`, { content: JSON.stringify(card) }, await this.options());
    if (res.data?.code !== 0) throw new ServiceUnavailableException('飞书补卡卡片更新待确认');
  }
  async downloadImage(messageId: string, imageKey: string) {
    const res = await this.http.axiosRef.get(`${BASE}/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(imageKey)}`, {
      ...await this.options(), params: { type: 'image' }, responseType: 'arraybuffer', maxContentLength: MAX_CORRECTION_IMAGE,
    });
    return validatedPicture(Buffer.from(res.data as ArrayBuffer));
  }
}

export function validatedPicture(bytes: Buffer) {
  if (bytes.length < 12 || bytes.length > MAX_CORRECTION_IMAGE) throw new BadRequestException('举证图片须小于或等于 5 MiB');
  const mime = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? 'image/jpeg'
    : bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'image/png'
    : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : undefined;
  if (!mime) throw new BadRequestException('举证只接受 JPG、PNG 和 WebP 图片');
  return { mime, bytes };
}
