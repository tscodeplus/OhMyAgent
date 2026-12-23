// ---------------------------------------------------------------------------
// Shared OpenAI-Realtime-style WebSocket endpoint resolution.
// ---------------------------------------------------------------------------
// Qwen ASR/TTS Realtime endpoints live under `/api-ws/v1/realtime?model=...`.
// Accept either a full `baseUrl`, a business-space domain/root, the native
// DashScope `/api-ws/v1/inference` URL some users already have configured, or
// a region name. Protocol, path and query-string details stay in this helper
// so vendor adapters only own their event protocol.

const DEFAULT_REALTIME_ENDPOINTS: Record<string, string> = {
  'cn-beijing': 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
  beijing: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
  'china-beijing': 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
  'ap-southeast-1': 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
  singapore: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
  intl: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
  international: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
};

export interface RealtimeEndpointConfig {
  baseUrl?: string;
  region?: string;
}

export function resolveRealtimeEndpoint(config: RealtimeEndpointConfig, model: string): string {
  const baseUrl = asNonEmptyString(config.baseUrl);
  const region = asNonEmptyString(config.region);
  let raw: string;

  if (baseUrl) {
    raw = baseUrl;
  } else if (region) {
    if (/^(wss?|https?):\/\//i.test(region)) {
      raw = region;
    } else {
      const mapped = DEFAULT_REALTIME_ENDPOINTS[region.toLowerCase()];
      if (!mapped) {
        throw new Error(
          `Unsupported DashScope region "${region}". Configure baseUrl to use a custom endpoint.`,
        );
      }
      raw = mapped;
    }
  } else {
    raw = DEFAULT_REALTIME_ENDPOINTS['cn-beijing'];
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid realtime endpoint URL: ${raw}`);
  }
  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error(`Realtime endpoint must be a WebSocket URL: ${raw}`);
  }

  const path = url.pathname.replace(/\/+$/, '');
  if (path === '' || path === '/') {
    url.pathname = '/api-ws/v1/realtime';
  } else if (/\/inference$/i.test(path)) {
    url.pathname = `${path.slice(0, -'/inference'.length)}/realtime`;
  } else if (/\/api-ws\/v1$/i.test(path)) {
    url.pathname = `${path}/realtime`;
  } else if (/\/(?:compatible-mode|api)\/v1$/i.test(path)) {
    // A console "Base URL" copied from the REST docs: keep the host and use
    // the realtime bridge path instead of the REST path.
    url.pathname = '/api-ws/v1/realtime';
  }
  url.searchParams.set('model', model);
  return url.toString();
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}
