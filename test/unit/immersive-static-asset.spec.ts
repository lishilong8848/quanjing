import express from 'express';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, unlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { IMMERSIVE_SCENE_CSP, UPS_BYPASS_PACKED_SCENE, UPS_BYPASS_SCENE } from '../../shared/immersive-sandbox';
import { servePrecompressedUps } from '../../server/common/immersive-static-asset';

it('negotiates only the versioned UPS sidecar, preserves CSP and falls back if the old package lacks it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ups-brotli-'));
  const original = join(root, UPS_BYPASS_SCENE);
  const plain = Buffer.from('<!doctype html><p>UPS training</p>'.repeat(100));
  await mkdir(dirname(original), { recursive: true });
  await writeFile(original, plain);
  const sidecar = original + '.br';
  const zipped = brotliCompressSync(plain);
  await writeFile(sidecar, zipped);
  const packed = join(root, UPS_BYPASS_PACKED_SCENE) + '.br';
  const packedBytes = brotliCompressSync(Buffer.from('<p>Lossless playback derivative</p>'));
  await writeFile(packed, packedBytes);
  const app = express();
  app.use(servePrecompressedUps(root));
  app.use(express.static(root));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const get = (accept: string, tail = '', method = 'GET', headers = {}, asset: string = UPS_BYPASS_SCENE) => new Promise<{
      body: Buffer; status?: number; headers: import('node:http').IncomingHttpHeaders;
    }>((resolve, reject) => {
      request({ hostname: '127.0.0.1', port, method, path: '/' + asset + tail,
        headers: { 'Accept-Encoding': accept, ...headers } }, response => {
        const parts: Buffer[] = [];
        response.on('data', part => parts.push(part));
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(parts) }));
        response.on('error', reject);
      }).on('error', reject).end();
    });
    const br = await get('gzip, br');
    expect(br.status).toBe(200);
    expect(br.headers).toMatchObject({ 'content-encoding': 'br', 'content-type': 'text/html; charset=utf-8',
      'content-security-policy': IMMERSIVE_SCENE_CSP, vary: 'Accept-Encoding', 'content-length': String(zipped.length),
      'cache-control': 'public, max-age=31536000, immutable' });
    expect(brotliDecompressSync(br.body)).toEqual(plain);
    expect(await get('br', '', 'HEAD')).toMatchObject({ status: 200, body: Buffer.alloc(0) });
    expect(await get('br', '', 'GET', { 'If-None-Match': br.headers.etag })).toMatchObject({ status: 304 });
    expect(await get('br;q=0, identity')).toMatchObject({ body: plain });
    expect(await get('br', '.br')).toMatchObject({ status: 404 });
    expect(await get('br', '', 'GET', { Range: 'bytes=0-5' })).toMatchObject({ status: 206, body: plain.subarray(0, 6) });
    await unlink(sidecar);
    expect(await get('br')).toMatchObject({ status: 200, body: plain });
    expect(await get('br', '', 'GET', {}, UPS_BYPASS_PACKED_SCENE)).toMatchObject({
      status: 200, body: packedBytes,
      headers: { 'content-encoding': 'br', 'content-security-policy': IMMERSIVE_SCENE_CSP },
    });
    expect(await get('gzip', '', 'GET', {}, UPS_BYPASS_PACKED_SCENE)).toMatchObject({ status: 404 });
    expect(await get('br', '.br', 'GET', {}, UPS_BYPASS_PACKED_SCENE)).toMatchObject({ status: 404 });
    await unlink(packed);
    expect(await get('br', '', 'GET', {}, UPS_BYPASS_PACKED_SCENE)).toMatchObject({ status: 404 });
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true });
  }
});
