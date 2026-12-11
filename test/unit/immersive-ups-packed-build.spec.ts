import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { IMMERSIVE_SCENE_DOCUMENT_PREFIX, UPS_BYPASS_PACKED_SCENE, UPS_BYPASS_SCENE } from '../../shared/immersive-sandbox';

const { createPackedUpsHtml, createPrivateUpsPlayback } = require('../../client/immersive-ups-build.cjs') as {
  createPackedUpsHtml(input: Buffer): Buffer;
  createPrivateUpsPlayback(input: Buffer, prefix: string): Buffer;
};
const model = /<script id="assembly-glb"[^>]+>([A-Za-z0-9+/=]+)<\/script>/;
const sha = (input: Buffer) => createHash('sha256').update(input).digest('hex');

function recoverModel(compiled: string): Buffer {
  const decoder = compiled.match(/const bytes = \((function transformGlb[\s\S]+?\n\})\)\(packed, true\);/);
  expect(decoder).not.toBeNull();
  const packed = Buffer.from(compiled.match(model)![1], 'base64');
  const decoded: Uint8Array = runInNewContext('(' + decoder![1] + ')(packed, true)', { packed, TextDecoder });
  return Buffer.from(decoded);
}

it('serves a deterministic derivative whose actual browser decoder restores the original GLB byte for byte', () => {
  const original = readFileSync(resolve(__dirname, '../../client/public', UPS_BYPASS_SCENE));
  const originalHash = sha(original);
  const built = createPackedUpsHtml(original);
  expect(UPS_BYPASS_PACKED_SCENE).toContain('.' + sha(built).slice(0, 8) + '.htm');
  expect(UPS_BYPASS_SCENE).toContain('.' + originalHash.slice(0, 8) + '.htm');
  expect(sha(recoverModel(built.toString('utf8')))).toBe(sha(Buffer.from(original.toString('utf8').match(model)![1], 'base64')));
  expect(sha(original)).toBe(originalHash);
});

it('separates the authorized shell from its lossless model and keeps the trusted prefix', () => {
  const input = readFileSync(resolve(__dirname, '../../client/public', UPS_BYPASS_SCENE));
  const result = createPrivateUpsPlayback(input, IMMERSIVE_SCENE_DOCUMENT_PREFIX);
  expect(result.subarray(0, 8).toString()).toBe('NTSIM001');
  const htmlEnd = 12 + result.readUInt32LE(8);
  const html = result.subarray(12, htmlEnd).toString();
  expect(html.startsWith(IMMERSIVE_SCENE_DOCUMENT_PREFIX)).toBe(true);
  expect(html).not.toContain('id="assembly-glb"');
  expect(html).toContain("nonce:location.hash.slice(1)},'*',[channel.port2]");
  const decoder = html.match(/const bytes = \((function transformGlb[\s\S]+?\n\})\)\(new Uint8Array\(data\), true\);/);
  expect(decoder).not.toBeNull();
  const decoded: Uint8Array = runInNewContext('(' + decoder![1] + ')(packed, true)', { packed: result.subarray(htmlEnd), TextDecoder });
  expect(sha(Buffer.from(decoded))).toBe(sha(Buffer.from(input.toString('utf8').match(model)![1], 'base64')));
});

it('restores one-element float and two-element index lanes without aliasing the source buffer', () => {
  const metadata = JSON.stringify({
    asset: { version: '2.0' }, buffers: [{ byteLength: 16 }],
    bufferViews: [{ buffer: 0, byteLength: 12 }, { buffer: 0, byteOffset: 12, byteLength: 4 }],
    accessors: [{ bufferView: 0, type: 'VEC3', componentType: 5126, count: 1 },
      { bufferView: 1, type: 'SCALAR', componentType: 5123, count: 2 }],
  });
  const json = Buffer.from(metadata.padEnd(Math.ceil(metadata.length / 4) * 4, ' '));
  const glb = Buffer.alloc(28 + json.length + 16);
  [0x46546c67, 2, glb.length, json.length, 0x4e4f534a].forEach((value, i) => glb.writeUInt32LE(value, i * 4));
  json.copy(glb, 20);
  glb.writeUInt32LE(16, 20 + json.length);
  glb.writeUInt32LE(0x004e4942, 24 + json.length);
  Buffer.from('0000803f000010c00000803effff0001', 'hex').copy(glb, 28 + json.length);
  const html = `<script id="assembly-glb" type="text/plain">${glb.toString('base64')}</script><script>
  const bytes = typeof Uint8Array.fromBase64 === 'function' ? Uint8Array.fromBase64(asset)
    : Uint8Array.from(atob(asset), character => character.charCodeAt(0));</script>`;
  expect(recoverModel(createPackedUpsHtml(html).toString('utf8'))).toEqual(glb);
});
