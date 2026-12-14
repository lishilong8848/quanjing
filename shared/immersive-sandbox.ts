// Preserve the standalone document byte for byte: the app build rewrites .html templates.
export const UPS_BYPASS_SCENE = 'immersive-scenarios/ups-maintenance-bypass.133f1d8f.htm';
// Browser playback derivative. The standalone download above remains unchanged.
export const UPS_BYPASS_PACKED_SCENE = 'immersive-scenarios/ups-maintenance-bypass.1a06fc91.htm';
export const UPS_BYPASS_SCENE_ID = 'ups-maintenance-bypass';
export const E_TRAINING_SCENE_ID = 'e-building-training';
export const IMMERSIVE_SANDBOX_PAGE = '/immersive-sandbox';
export const IMMERSIVE_SANDBOX_API = '/api/immersive-sandbox/scenes';
export const IMMERSIVE_UPS_PLAYBACK_TYPE = 'application/vnd.vnet.immersive-ups';
export const IMMERSIVE_SCENE_MAX_MB = 100;
export const IMMERSIVE_SCENE_MAX_BYTES = IMMERSIVE_SCENE_MAX_MB * 1024 * 1024;

export interface ImmersiveSandboxScene {
  id: string;
  title: string;
  category: string;
  description: string;
  /** File sizes for deciding whether to preload an authenticated scene. */
  bytes?: number;
  transferBytes?: number;
}

export interface ImmersiveSandboxCatalog {
  scenes: ImmersiveSandboxScene[];
  canUpload: boolean;
  builtInRemoved?: boolean;
  trainingAvailable?: boolean;
}

// The model uses inline JS and local blob textures, never platform APIs or remote resources.
export const IMMERSIVE_SCENE_CONTENT_CSP = [
  "default-src 'none'", "script-src 'unsafe-inline' blob: data:",
  "style-src 'unsafe-inline' data: blob:", 'img-src data: blob:', 'connect-src data: blob:',
  'font-src data: blob:', 'media-src data: blob:', 'worker-src blob:', "form-action 'none'", "base-uri 'none'",
].join('; ');
export const IMMERSIVE_SCENE_CSP = `sandbox allow-scripts; ${IMMERSIVE_SCENE_CONTENT_CSP}; frame-ancestors 'self'`;
// The isolated blob document does not inherit the source download's response headers.
export const IMMERSIVE_SCENE_DOCUMENT_PREFIX =
  '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="' +
  IMMERSIVE_SCENE_CONTENT_CSP.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') +
  '">\n';
