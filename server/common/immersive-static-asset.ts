import { join } from 'node:path';
import type { RequestHandler, Response } from 'express';
import { IMMERSIVE_SCENE_CSP, UPS_BYPASS_PACKED_SCENE, UPS_BYPASS_SCENE } from '../../shared/immersive-sandbox';
import { staticAssetCacheControl } from './static-asset-cache';

const scenePath = '/' + UPS_BYPASS_SCENE;
const packedPath = '/' + UPS_BYPASS_PACKED_SCENE;
const sceneHeaders = {
  'Content-Security-Policy': IMMERSIVE_SCENE_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

export function applyImmersiveAssetHeaders(response: Response) {
  response.set(sceneHeaders);
}

export function servePrecompressedUps(clientDir: string): RequestHandler {
  return (req, res, next) => {
    if (req.path === scenePath + '.br' || req.path === packedPath + '.br') { res.sendStatus(404); return; }
    const packed = req.path === packedPath;
    if ((!packed && req.path !== scenePath) || (req.method !== 'GET' && req.method !== 'HEAD')) { next(); return; }
    const asset = join(clientDir, packed ? UPS_BYPASS_PACKED_SCENE : UPS_BYPASS_SCENE);
    const fallback = () => { if (packed) res.sendStatus(404); else next(); };
    res.vary('Accept-Encoding');
    if (req.headers.range || !req.acceptsEncodings('br')) { fallback(); return; }
    res.sendFile(asset + '.br', {
      acceptRanges: false,
      headers: {
        ...sceneHeaders,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Encoding': 'br',
        'Cache-Control': staticAssetCacheControl(asset),
      },
    }, (error?: NodeJS.ErrnoException) => {
      if (error && !res.headersSent && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) fallback();
      else if (error) next(error);
    });
  };
}
