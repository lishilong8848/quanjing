import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readEnv } from './external-services.config';

export interface ChatModelConfig {
  apiKey: string;
  endpoint: string;
  model: string;
}

export function readChatModelConfig(feature: 'assistant' | 'alarm-review'): ChatModelConfig | null {
  const dedicated = 'NANTONG_ASSISTANT_AI';
  const useDedicated = feature === 'assistant' &&
    ['API_KEY', 'BASE_URL', 'MODEL'].some(field => !!readEnv(`${dedicated}_${field}`));
  // Select one complete profile. Never send another profile's key to a new endpoint.
  const prefix = useDedicated ? dedicated : 'TODAY_OPERATIONS_ALARM_AI';
  let apiKey = readEnv(`${prefix}_API_KEY`);
  let model = readEnv(`${prefix}_MODEL`) || 'WanWu/Deepseek-Auto';
  let base = readEnv(`${prefix}_BASE_URL`) || 'https://wan.vnet.com/v1';
  if (feature === 'assistant' && !useDedicated) {
    try {
      const profile = JSON.parse(readFileSync(resolve('.runtime/nantong-assistant-model.json'), 'utf8'));
      if (typeof profile?.apiKey !== 'string' || typeof profile.model !== 'string' ||
          typeof profile.baseUrl !== 'string' || !profile.model.trim() || !profile.baseUrl.trim()) return null;
      apiKey = profile.apiKey.trim();
      model = profile.model.trim();
      base = profile.baseUrl.trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
  }
  if (!apiKey) return null;
  try {
    const url = new URL(base);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    const path = url.pathname.replace(/\/+$/u, '');
    url.pathname = path.endsWith('/chat/completions') ? path : path + '/chat/completions';
    return { apiKey, model, endpoint: url.href };
  } catch {
    return null;
  }
}
