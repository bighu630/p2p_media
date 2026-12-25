import { getEndpointConfig } from '../config';
import type { BackendNode, Channel, ChannelSegmentsResponse, ChatMessage, IngestJob, NodeStats, Schedule, SourceType, VideoAsset } from '../types';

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
      ingestHost: string;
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

  listSchedules(channelId?: string) {
    const qs = channelId ? `?channelId=${encodeURIComponent(channelId)}` : '';
    return this.request<{ schedules: Schedule[]; serverNow: number }>(`/api/v1/admin/schedules${qs}`);
  }

  createSchedule(input: {
    channelId: string;
    title?: string;
    sourceType: SourceType;
    assetId?: string;
    loop?: boolean;
    transcode?: boolean;
    port?: number;
    startAt: number;
  }) {
    return this.request<Schedule>('/api/v1/admin/schedules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  deleteSchedule(scheduleId: string) {
    return this.request<{ deleted: string }>(`/api/v1/admin/schedules/${encodeURIComponent(scheduleId)}`, {
      method: 'DELETE',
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

export async function fetchChannelSegments(
  edgeNodes: string[],
  channelId: string
): Promise<ChannelSegmentsResponse | null> {
  const nodes = Array.from(new Set(edgeNodes.filter(Boolean)));
  if (nodes.length === 0) return null;

  const settled = await Promise.allSettled(
    nodes.map(async (edge) => {
      const base = edge.replace(/\/+$/, '');
      const resp = await fetch(
        `${base}/api/v1/channels/${encodeURIComponent(channelId)}/segments`,
        { cache: 'no-store', signal: AbortSignal.timeout(5000) }
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return (await resp.json()) as ChannelSegmentsResponse;
    })
  );

  let best: ChannelSegmentsResponse | null = null;
  for (const res of settled) {
    if (res.status === 'fulfilled' && res.value && res.value.segments?.length > 0) {
      if (!best || res.value.segments.length > best.segments.length) {
        best = res.value;
      }
    }
  }
  return best;
}

export async function fetchTimelineDanmaku(
  channelId: string,
  epoch?: number
): Promise<ChatMessage[]> {
  const { signalingUrl } = getEndpointConfig();
  const qs = epoch && epoch > 0 ? `?epoch=${encodeURIComponent(String(epoch))}` : '';
  try {
    const resp = await fetch(
      `${signalingUrl}/api/rooms/${encodeURIComponent(channelId)}/danmaku${qs}`,
      { cache: 'no-store', signal: AbortSignal.timeout(5000) }
    );
    if (!resp.ok) return [];
    const data = (await resp.json()) as { messages?: ChatMessage[] };
    return data.messages ?? [];
  } catch {
    return [];
  }
}

export function formatMediaTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatCountdown(targetMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  if (diffSec <= 0) return '即将开播';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (days > 0) return `${days}天 ${pad(hours)}:${pad(mins)}:${pad(secs)}`;
  if (hours > 0) return `${pad(hours)}:${pad(mins)}:${pad(secs)}`;
  return `${pad(mins)}:${pad(secs)}`;
}

export function formatScheduleTime(tsMs: number): string {
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const timePart = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (sameDay) return `今天 ${timePart}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${timePart}`;
}
