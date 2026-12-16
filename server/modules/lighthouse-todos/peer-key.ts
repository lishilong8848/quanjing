import { createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';

const peerUrl = 'https://dt.sjhl.online:18443/api/personal-todos/peer-key';
const context = 'lighthouse-panorama/personal-todos/1';
const pair = generateKeyPairSync('x25519');
const publicHex = Buffer.from(pair.publicKey.export({format:'jwk'}).x!, 'base64url').toString('hex');

function configured() {
  const text = process.env.LIGHTHOUSE_PANORAMA_TODO_KEY?.trim();
  if (!text) return null;
  if (!/^[a-f0-9]{64}$/.test(text)) throw new ServiceUnavailableException('待办自动通信已停用');
  return Buffer.from(text, 'hex');
}

export function publicPeerKey() {
  if (configured()) throw new ServiceUnavailableException('已使用独立配置');
  return { publicKey: publicHex };
}

// The peer is authenticated by its fixed HTTPS origin, never a caller-provided key or URL.
export class PeerKey {
  private cached?: { key: Buffer; expires: number };
  private inFlight?: Promise<Buffer>;
  private nextAttempt = 0;

  async get(refresh = false, localOnly = false): Promise<Buffer> {
    const manual = configured();
    if (manual) return manual;
    const now = Date.now();
    if (this.cached && this.cached.expires > now && (!refresh || this.nextAttempt > now)) return this.cached.key;
    if (this.inFlight) return this.inFlight;
    if (localOnly || now < this.nextAttempt) throw new ServiceUnavailableException('灯塔身份待核实');
    this.nextAttempt = now + 5000;
    this.inFlight = this.load().then(key => {
      // A successful initial exchange does not block one immediate peer restart.
      if (!refresh) this.nextAttempt = 0;
      return key;
    }).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  private async load(): Promise<Buffer> {
    try {
      const reply = await fetch(peerUrl, { redirect:'error', signal:AbortSignal.timeout(1800), cache:'no-store' });
      if (!reply.ok) throw new Error();
      const peer = (await reply.json() as {publicKey?:string}).publicKey;
      if (typeof peer !== 'string' || !/^[a-f0-9]{64}$/.test(peer)) throw new Error();
      const publicKey = createPublicKey({format:'jwk',key:{kty:'OKP',crv:'X25519',x:Buffer.from(peer,'hex').toString('base64url')}});
      const secret = diffieHellman({ privateKey: pair.privateKey, publicKey });
      const key = Buffer.from(hkdfSync('sha256',secret,Buffer.from(peer+publicHex,'hex'),context,32));
      this.cached = { key, expires: Date.now()+300000 };
      return key;
    } catch {
      throw new ServiceUnavailableException('灯塔身份待核实');
    }
  }
}

// Both signatures derive from the same authenticated peer. Polling must not start another exchange.
export const lighthousePeerKey = new PeerKey();
