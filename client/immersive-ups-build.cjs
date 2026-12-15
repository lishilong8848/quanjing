'use strict';

// Float and index lanes keep exactly the original bits but make adjacent bytes
// more compressible. The same function restores those bits in the built-in viewer.
function transformGlb(input, unpack) {
  const output = new Uint8Array(input);
  const source = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const target = new DataView(output.buffer);
  if (source.getUint32(0, true) !== 0x46546c67 || source.getUint32(4, true) !== 2 ||
      source.getUint32(8, true) !== input.length || source.getUint32(16, true) !== 0x4e4f534a) throw Error('Invalid UPS GLB');
  const jsonEnd = 20 + source.getUint32(12, true);
  const start = jsonEnd + 8;
  if (source.getUint32(jsonEnd + 4, true) !== 0x004e4942 || start + source.getUint32(jsonEnd, true) !== input.length) {
    throw Error('Unsupported UPS buffer');
  }
  const gltf = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input.subarray(20, jsonEnd)));
  const dimensions = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
  const widths = { 5123: 2, 5125: 4, 5126: 4 };
  const rangeEnds = gltf.bufferViews.map(view => [view.byteOffset || 0, view.byteLength])
    .sort(([a], [b]) => a - b);
  let end = 0;
  for (const [offset, length] of rangeEnds) {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < end || length < 1 ||
        start + offset + length > input.length) throw Error('Invalid UPS buffer view');
    end = offset + length;
  }
  const visited = new Set();
  for (const accessor of gltf.accessors) {
    const view = gltf.bufferViews[accessor.bufferView];
    const dims = dimensions[accessor.type], width = widths[accessor.componentType];
    const count = accessor.count, pos = start + (view?.byteOffset || 0);
    if (!view || view.buffer !== 0 || !dims || !width || accessor.sparse || accessor.byteOffset ||
        view.byteStride || !Number.isSafeInteger(count) || count < 1 || count * dims * width !== view.byteLength ||
        visited.has(accessor.bufferView)) throw Error('Unsupported UPS accessor');
    visited.add(accessor.bufferView);
    for (let dim = 0; dim < dims; dim++) {
      let previous = 0;
      for (let i = 0; i < count; i++) {
        const element = pos + (i * dims + dim) * width;
        const lane = pos + dim * width * count + i;
        if (unpack) {
          let delta = 0;
          for (let byte = 0; byte < width; byte++) delta |= input[lane + byte * count] << (byte * 8);
          previous = (previous + delta) >>> 0;
          if (width === 4) target.setUint32(element, previous, true);
          else { previous &= 0xffff; target.setUint16(element, previous, true); }
        } else {
          const value = width === 4 ? source.getUint32(element, true) : source.getUint16(element, true);
          const delta = value - previous;
          for (let byte = 0; byte < width; byte++) output[lane + byte * count] = delta >>> (byte * 8);
          previous = value;
        }
      }
    }
  }
  return output;
}

const modelSource = /(<script id="assembly-glb"[^>]+>)([A-Za-z0-9+/=]+)(<\/script>)/;
const decoderSource = /  const bytes = typeof Uint8Array\.fromBase64 === 'function' \? Uint8Array\.fromBase64\(asset\)\s*:\s*Uint8Array\.from\(atob\(asset\), character => character\.charCodeAt\(0\)\);/;
// The public scene name is content-addressed and must be stable across checkouts.
const transformSource = transformGlb.toString().replace(/\r\n/g, '\n');

function createPackedUpsHtml(originalHtml) {
  const html = originalHtml.toString();
  const model = modelSource.exec(html);
  if (!model || !decoderSource.test(html)) throw Error('UPS build input does not match the embedded model and decoder');
  const canonical = Buffer.from(model[2], 'base64');
  const packed = Buffer.from(transformGlb(canonical, false));
  if (!canonical.equals(Buffer.from(transformGlb(packed, true)))) throw Error('UPS model changed during lossless packing');
  return Buffer.from(html.replace(modelSource, (_, open, ignored, close) => open + packed.toString('base64') + close)
    .replace(decoderSource, () => `  const packed = typeof Uint8Array.fromBase64 === 'function' ? Uint8Array.fromBase64(asset) : (() => {
    const binary = atob(asset);
    const decoded = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) decoded[i] = binary.charCodeAt(i);
    return decoded;
  })();
  const bytes = (${transformSource})(packed, true);`));
}

function createPrivateUpsPlayback(originalHtml, prefix) {
  const html = originalHtml.toString();
  const model = modelSource.exec(html);
  if (!model || !decoderSource.test(html)) throw Error('UPS build input does not match the embedded model and decoder');
  const canonical = Buffer.from(model[2], 'base64');
  const packed = Buffer.from(transformGlb(canonical, false));
  if (!canonical.equals(Buffer.from(transformGlb(packed, true)))) throw Error('UPS model changed during lossless packing');

  const source = "  const asset = document.getElementById('assembly-glb').textContent.trim();";
  const uploadLoader = /  new THREE\.GLTFLoader\(manager\)\.parse\(bytes\.buffer, '', gltf => \{\s*try \{ attach\(gltf\); \} catch \(error\) \{ fail\(error\); \}\s*\}, fail\);/;
  if (!html.includes(source) || !uploadLoader.test(html)) throw Error('The expected UPS loader is unavailable');
  const playback = html.replace(modelSource, '')
    .replace(source, '')
    .replace(decoderSource, '')
    .replace(uploadLoader, () => `  const channel = new MessageChannel();
  channel.port1.onmessage = ({data}) => {
    channel.port1.close();
    try {
      if (!(data instanceof ArrayBuffer)) throw Error('Invalid UPS model response');
      const bytes = (${transformSource})(new Uint8Array(data), true);
      new THREE.GLTFLoader(manager).parse(bytes.buffer, '', gltf => {
        try { attach(gltf); } catch (error) { fail(error); }
      }, fail);
    } catch (error) { fail(error); }
  };
  parent.postMessage({type:'vnet-ups-model-request',nonce:location.hash.slice(1)},'*',[channel.port2]);`);
  const document = Buffer.from(prefix + playback.replace(/^\uFEFF/u, ''));
  const header = Buffer.alloc(12);
  header.write('NTSIM001', 'ascii');
  header.writeUInt32LE(document.length, 8);
  return Buffer.concat([header, document, packed]);
}

module.exports = { createPackedUpsHtml, createPrivateUpsPlayback };
