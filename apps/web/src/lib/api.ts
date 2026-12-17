import { getEndpointConfig } from '../config';
import type { BackendNode, Channel, IngestJob, NodeStats, VideoAsset } from '../types';

export interface ChannelsDiscoveryResult {
  channels: Channel[];
  edgeNodes: string[];
  nodes: BackendNode[];
  source: 'signaling' | 'direct-backend';
}

export async function discoverCluster(): Promise<ChannelsDiscoveryResult> {
  const { signalingUrl, fallbackBackendUrl } = getEndpointConfig();

  // Prefer Cloudflare Worker RegistryDO
  try {
    const [chResp, nodeResp] = await Promise.all([
      fetch(`${signalingUrl}/api/channels`, { signal: AbortSignal.timeout(4000) }),
      fetch(`${signalingUrl}/api/nodes`, { signal: AbortSignal.timeout(4000) }),
    ]);

    if (chResp.ok && nodeResp.ok) {
      const chData = (await chResp.json()) as { channels: Channel[]; edgeNodes: string[] };
      const nodeData = (await nodeResp.json()) as { nodes: BackendNode[] };
      if (nodeData.nodes.length > 0 || chData.channels.length > 0) {
        return {
          channels: chData.channels,
          edgeNodes: chData.edgeNodes.length > 0 ? chData.edgeNodes : [fallbackBackendUrl],
          nodes: nodeData.nodes,
          source: 'signaling',
        };
      }
    }
  } catch {
    // Fall back to direct backend node query
  }

  // Fallback directly to configured backend node (useful for quick local runs without signaling)
  try {
    const [chResp, infoResp] = await Promise.all([
      fetch(`${fallbackBackendUrl}/api/v1/channels`, { signal: AbortSignal.timeout(4000) }),
      fetch(`${fallbackBackendUrl}/api/v1/node/info`, { signal: AbortSignal.timeout(4000) }),
    ]);
    if (chResp.ok && infoResp.ok) {
      const chData = (await chResp.json()) as { channels: Channel[] };
      const info = (await infoResp.json()) as {
        nodeId: string;
        role: string;
        region: string;
        publicUrl: string;
        p2pUrl: string;
        ffmpegAvailable: boolean;
        peers: BackendNode['peers'];
        stats: NodeStats;
      };
      const node: BackendNode = {
        nodeId: info.nodeId,
        role: info.role,
        region: info.region,
        publicUrl: info.publicUrl || fallbackBackendUrl,
        p2pUrl: info.p2pUrl || fallbackBackendUrl,
        peerCount: info.peers?.length ?? 0,
        peers: info.peers ?? [],
        ffmpegAvailable: info.ffmpegAvailable,
        stats: info.stats,
        channels: chData.channels,
      };
      const edgeUrls = [
        fallbackBackendUrl,
        ...(info.peers ?? []).map((p) => p.publicUrl).filter(Boolean),
      ];
      return {
        channels: chData.channels,
        edgeNodes: Array.from(new Set(edgeUrls)),
        nodes: [node],
        source: 'direct-backend',
      };
    }
  } catch {
    // offline
  }

  return {
    channels: [],
    edgeNodes: [fallbackBackendUrl],
    nodes: [],
    source: 'direct-backend',
  };
}

export class AdminClient {
  constructor(
    private baseUrl: string,
    private token: string
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private headers(extra?: Record<string, string>): HeadersInit {
    return {
      Authorization: `Bearer ${this.token}`,
      ...extra,
    };
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const resp = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        ...this.headers(),
        ...(init?.headers || {}),
      },
    });
    if (!resp.ok) {
      const msg = await resp.text();
      throw new Error(msg.trim() || `HTTP ${resp.status}`);
    }
    return (await resp.json()) as T;
  }

  getCluster() {
    return this.request<{
      self: BackendNode['peers'][number];
      ffmpegAvailable: boolean;
      rtmpPort: number;
      srtPort: number;
      peers: BackendNode['peers'];
      jobs: IngestJob[];
      stats: NodeStats;
    }>('/api/v1/admin/cluster');
  }

  listChannels() {
    return this.request<{ channels: Channel[] }>('/api/v1/admin/channels');
  }

  createChannel(input: { id?: string; name: string; description: string }) {
    return this.request<Channel>('/api/v1/admin/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  deleteChannel(channelId: string) {
    return this.request<{ deleted: string }>(`/api/v1/admin/channels/${encodeURIComponent(channelId)}`, {
      method: 'DELETE',
    });
  }

  listAssets() {
    return this.request<{ assets: VideoAsset[] }>('/api/v1/admin/assets');
  }

  uploadAsset(file: File, onProgress?: (pct: number) => void): Promise<VideoAsset> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${this.baseUrl}/api/v1/admin/assets/upload`);
      xhr.setRequestHeader('Authorization', `Bearer ${this.token}`);
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(Math.round((ev.loaded / ev.total) * 100));
        }
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText) as VideoAsset);
          } catch {
            reject(new Error('Invalid server response'));
          }
        } else {
          reject(new Error(xhr.responseText || `Upload failed (${xhr.status})`));
        }
      };
      xhr.onerror = () => reject(new Error('Network error while uploading'));

      const form = new FormData();
      form.append('file', file);
      xhr.send(form);
    });
  }

  deleteAsset(assetId: string) {
    return this.request<{ deleted: string }>(`/api/v1/admin/assets/${encodeURIComponent(assetId)}`, {
      method: 'DELETE',
    });
  }

  startVODLive(channelId: string, opts: { assetId: string; loop: boolean; transcode: boolean }) {
    return this.request<IngestJob>(`/api/v1/admin/channels/${encodeURIComponent(channelId)}/broadcast/vod`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    });
  }

  startRTMPListen(channelId: string, opts: { port?: number; transcode: boolean }) {
    return this.request<IngestJob>(`/api/v1/admin/channels/${encodeURIComponent(channelId)}/ingest/rtmp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    });
  }

  startSRTListen(channelId: string, opts: { port?: number; transcode: boolean }) {
    return this.request<IngestJob>(`/api/v1/admin/channels/${encodeURIComponent(channelId)}/ingest/srt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    });
  }

  stopChannel(channelId: string) {
    return this.request<{ stopped: string }>(`/api/v1/admin/channels/${encodeURIComponent(channelId)}/stop`, {
      method: 'POST',
    });
  }

  connectPeer(peerUrl: string) {
    return this.request<{ connected: string; peers: BackendNode['peers'] }>('/api/v1/admin/peers/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ peerUrl }),
    });
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}
