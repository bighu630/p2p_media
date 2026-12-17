const STORAGE_KEY = 'meshcinema_endpoints_v1';

export interface EndpointConfig {
  signalingUrl: string;
  fallbackBackendUrl: string;
}

const DEFAULT_CONFIG: EndpointConfig = {
  signalingUrl: (import.meta.env.VITE_SIGNALING_URL as string | undefined)?.replace(/\/+$/, '') || 'http://localhost:8787',
  fallbackBackendUrl: (import.meta.env.VITE_BACKEND_URL as string | undefined)?.replace(/\/+$/, '') || 'http://localhost:8080',
};

export function getEndpointConfig(): EndpointConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<EndpointConfig>;
      return {
        signalingUrl: (parsed.signalingUrl || DEFAULT_CONFIG.signalingUrl).replace(/\/+$/, ''),
        fallbackBackendUrl: (parsed.fallbackBackendUrl || DEFAULT_CONFIG.fallbackBackendUrl).replace(/\/+$/, ''),
      };
    }
  } catch {
    // ignore storage errors
  }
  return { ...DEFAULT_CONFIG };
}

export function saveEndpointConfig(cfg: EndpointConfig): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        signalingUrl: cfg.signalingUrl.replace(/\/+$/, ''),
        fallbackBackendUrl: cfg.fallbackBackendUrl.replace(/\/+$/, ''),
      })
    );
  } catch {
    // ignore storage errors
  }
}

export function toWebSocketUrl(httpUrl: string): string {
  if (httpUrl.startsWith('https://')) {
    return 'wss://' + httpUrl.slice('https://'.length);
  }
  if (httpUrl.startsWith('http://')) {
    return 'ws://' + httpUrl.slice('http://'.length);
  }
  return httpUrl;
}
