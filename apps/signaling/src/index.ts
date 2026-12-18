import type { Env } from './types';

export { RoomDO } from './roomDO';
export { RegistryDO } from './registryDO';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function withCORS(resp: Response): Response {
  // WebSocket 101 responses must be returned as-is
  if (resp.status === 101) return resp;
  const headers = new Headers(resp.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    headers.set(k, v);
  }
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/health') {
      return withCORS(
        Response.json({
          status: 'ok',
          service: 'p2p-media-signaling',
          ts: Date.now(),
        })
      );
    }

    // Room WebSocket & Room stats -> RoomDO
    const roomMatch = path.match(/^\/ws\/room\/([a-zA-Z0-9_-]+)$/);
    if (roomMatch) {
      const channelId = roomMatch[1];
      const stub = env.ROOM_DO.get(env.ROOM_DO.idFromName(channelId));
      return stub.fetch(request);
    }

    const roomApiMatch = path.match(/^\/api\/rooms\/([a-zA-Z0-9_-]+)\/(stats|danmaku)$/);
    if (roomApiMatch) {
      const channelId = roomApiMatch[1];
      const stub = env.ROOM_DO.get(env.ROOM_DO.idFromName(channelId));
      return withCORS(await stub.fetch(request));
    }

    // Distributed Backend Node Registry -> global RegistryDO
    if (
      path === '/api/internal/nodes/heartbeat' ||
      path === '/api/nodes' ||
      path === '/api/channels'
    ) {
      const stub = env.REGISTRY_DO.get(env.REGISTRY_DO.idFromName('global'));
      return withCORS(await stub.fetch(request));
    }

    return withCORS(new Response('Not Found', { status: 404 }));
  },
};
