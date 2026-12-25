import { DurableObject } from 'cloudflare:workers';
import type { BackendNodeRecord, Env, PublicChannel } from './types';

const NODE_TTL_MS = 35_000;

export class RegistryDO extends DurableObject<Env> {
  private nodes = new Map<string, BackendNodeRecord>();

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'POST' && path === '/api/internal/nodes/heartbeat') {
      return this.handleHeartbeat(request);
    }
    if (request.method === 'GET' && path === '/api/nodes') {
      return this.handleGetNodes();
    }
    if (request.method === 'GET' && path === '/api/channels') {
      return this.handleGetChannels();
    }
    return new Response('Not Found', { status: 404 });
  }

  private pruneExpired(now: number): void {
    for (const [id, rec] of this.nodes.entries()) {
      if (now - rec.lastHeartbeatAt > NODE_TTL_MS) {
        this.nodes.delete(id);
      }
    }
  }

  private async handleHeartbeat(request: Request): Promise<Response> {
    const auth = request.headers.get('Authorization') || '';
    if (this.env.ADMIN_TOKEN && auth !== `Bearer ${this.env.ADMIN_TOKEN}`) {
      return new Response('Unauthorized', { status: 401 });
    }

    const body = (await request.json()) as Partial<BackendNodeRecord>;
    if (!body.nodeId || !body.publicUrl) {
      return new Response('Missing nodeId or publicUrl', { status: 400 });
    }

    const now = Date.now();
    this.pruneExpired(now);

    const record: BackendNodeRecord = {
      nodeId: body.nodeId,
      role: body.role || 'hybrid',
      region: body.region || 'default',
      publicUrl: body.publicUrl.replace(/\/+$/, ''),
      p2pUrl: (body.p2pUrl || body.publicUrl).replace(/\/+$/, ''),
      peerCount: body.peerCount ?? 0,
      peers: body.peers ?? [],
      ffmpegAvailable: Boolean(body.ffmpegAvailable),
      stats: body.stats ?? {
        originBytes: 0,
        p2pReceivedBytes: 0,
        p2pSentBytes: 0,
        httpServedBytes: 0,
        cacheHits: 0,
        cacheMisses: 0,
        cachedSegments: 0,
        cacheUsedBytes: 0,
        cacheMaxBytes: 0,
      },
      channels: body.channels ?? [],
      timestamp: body.timestamp ?? now,
      lastHeartbeatAt: now,
    };

    this.nodes.set(record.nodeId, record);

    return Response.json({
      ok: true,
      activeNodes: this.nodes.size,
      peers: Array.from(this.nodes.values()).map((n) => ({
        nodeId: n.nodeId,
        p2pUrl: n.p2pUrl,
        publicUrl: n.publicUrl,
        role: n.role,
        region: n.region,
      })),
    });
  }

  private handleGetNodes(): Response {
    const now = Date.now();
    this.pruneExpired(now);

    const list = Array.from(this.nodes.values()).sort((a, b) => {
      // Prefer edge/hybrid nodes for viewer playback distribution
      const roleRank = (r: string) => (r === 'edge' ? 0 : r === 'hybrid' ? 1 : 2);
      if (roleRank(a.role) !== roleRank(b.role)) {
        return roleRank(a.role) - roleRank(b.role);
      }
      return a.nodeId.localeCompare(b.nodeId);
    });

    return Response.json({
      nodes: list,
      timestamp: now,
    });
  }

  private handleGetChannels(): Response {
    const now = Date.now();
    this.pruneExpired(now);

    const merged = new Map<string, PublicChannel>();
    const roleRank = (r: string) => (r === 'edge' ? 0 : r === 'hybrid' ? 1 : 2);
    const sortedNodes = Array.from(this.nodes.values()).sort((a, b) => {
      if (roleRank(a.role) !== roleRank(b.role)) {
        return roleRank(a.role) - roleRank(b.role);
      }
      return a.nodeId.localeCompare(b.nodeId);
    });

    const edgeUrls: string[] = [];
    const originFallbackUrls: string[] = [];
    for (const node of sortedNodes) {
      if (node.role === 'origin') {
        originFallbackUrls.push(node.publicUrl);
      } else {
        edgeUrls.push(node.publicUrl);
      }
      for (const ch of node.channels) {
        const prev = merged.get(ch.id);
        if (!prev || ch.updatedAt > prev.updatedAt || (ch.live && !prev.live)) {
          merged.set(ch.id, ch);
        }
      }
    }
    // Keep pure origin nodes strictly at the end as emergency fallback when edges exist
    const orderedEdgeUrls = [...edgeUrls, ...originFallbackUrls];

    const channels = Array.from(merged.values()).sort((a, b) => {
      if (a.live !== b.live) return a.live ? -1 : 1;
      return a.id.localeCompare(b.id);
    });

    return Response.json({
      channels,
      edgeNodes: orderedEdgeUrls,
      nodeCount: this.nodes.size,
      timestamp: now,
    });
  }
}
