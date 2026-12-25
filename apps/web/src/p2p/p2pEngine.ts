import { getEndpointConfig, toWebSocketUrl } from '../config';
import type { ChatMessage, LocalP2PStats, PlaybackMode, RoomSwarmStats } from '../types';
import {
  CHUNK_SIZE,
  PIECE_SIZE,
  decodePieceFrame,
  encodePieceFrame,
  type PeerControlMessage,
} from './protocol';
import { SegmentCache } from './segmentCache';

const TARGET_WEBRTC_PEERS = 8;
const MAX_WEBRTC_PEERS = 12;
const MAX_CONCURRENT_UPLOADS = 3;
const MAX_UPLOADS_PER_PEER = 2;
const MAX_DC_BUFFERED = 256 * 1024;
const LOW_DC_BUFFERED = 64 * 1024;
const MAX_PARALLEL_PIECE_REQS = 6;
const MAX_INFLIGHT_PER_PEER = 2;
const HTTP_SEGMENT_TIMEOUT_MS = 18_000;
const HTTP_PLAYLIST_TIMEOUT_MS = 6_000;
const LIVE_PREFETCH_CONCURRENCY = 2;

function loadIceServers(): RTCIceServer[] {
  const raw = import.meta.env.VITE_ICE_SERVERS as string | undefined;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as RTCIceServer[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    } catch {
      // fall through to defaults
    }
  }
  return [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];
}

const ICE_SERVERS: RTCIceServer[] = loadIceServers();

interface PeerConn {
  peerId: string;
  nickname: string;
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  pendingIce: RTCIceCandidateInit[];
  createdAt: number;
  disconnectedAt: number | null;
  chunksShared: number;
  inflightReqs: number;
  ewmaBps: number; // estimated download throughput from this peer
  busyUntil: number;
  recentTimeouts: number;
}

interface PendingPieceReq {
  reqId: number;
  segmentId: string;
  pieceIndex: number;
  peerId: string;
  startedAt: number;
  totalBytes: number;
  buffer: Uint8Array | null;
  receivedBytes: number;
  receivedOffsets: Set<number>;
  timer: number;
  resolve: (res: { ok: boolean; data?: Uint8Array; reason?: 'missing' | 'busy' | 'timeout' | 'closed' }) => void;
}

interface ActiveUpload {
  peerId: string;
  reqId: number;
  cancelled: boolean;
}

interface ClaimResponse {
  action: 'p2p' | 'wait_p2p' | 'defer' | 'fetch_http';
  holders?: string[];
  fetchers?: string[];
  suggestPeers?: { peerId: string; nickname: string }[];
  retryAfterMs?: number;
  leaseMs?: number;
  meta?: { totalBytes: number; totalPieces: number };
}

interface PlaylistResponse {
  action: 'cached' | 'fetch_http';
  text?: string;
  edgeUrl?: string;
  ageMs?: number;
}

interface SwarmEvent {
  type: 'have' | 'segment_ready' | 'lease_released' | 'peer_open';
  peerId?: string;
}

interface InflightSegmentTask {
  promise: Promise<ArrayBuffer | null>;
  urgent: boolean;
  onUrgentBump?: () => void;
}

export interface AcquireSegmentOptions {
  channelId: string;
  seq: number;
  edgeNodes: string[];
  segmentUrl?: string;
  urgent: boolean;
  signal?: AbortSignal;
}

export interface AcquirePlaylistOptions {
  kind: 'live' | 'dvr';
  originalUrl: string;
  edgeNodes: string[];
  signal?: AbortSignal;
}

export interface P2PEngineCallbacks {
  onStats?: (stats: LocalP2PStats) => void;
  onChat?: (messages: ChatMessage[], incoming?: ChatMessage) => void;
}

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function parseSeqFromFilename(filename: string): number {
  const m = filename.match(/(\d+)(?=\.[^.]+$)/);
  return m ? Number(m[1]) : 0;
}

function rewriteToEdge(originalUrl: string, edgeBaseUrl: string): string {
  if (!edgeBaseUrl) return originalUrl;
  try {
    const parsed = new URL(originalUrl);
    const base = edgeBaseUrl.replace(/\/+$/, '');
    return `${base}${parsed.pathname}${parsed.search}`;
  } catch {
    return originalUrl;
  }
}

export class P2PEngine {
  readonly peerId: string;
  readonly cache = new SegmentCache(192 * 1024 * 1024);

  private nickname: string;
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private statsTimer: number | null = null;
  private maintTimer: number | null = null;
  private destroyed = false;

  private peers = new Map<string, PeerConn>();
  // Segment availability index across connected peers
  private segmentMeta = new Map<string, { totalBytes: number; totalPieces: number }>();
  private segmentFullHolders = new Map<string, Set<string>>(); // segmentId -> Set<peerId>
  private segmentPieceHolders = new Map<string, Map<number, Set<string>>>(); // segmentId -> pieceIndex -> Set<peerId>
  private segmentListeners = new Map<string, Set<(ev: SwarmEvent) => void>>();

  // Pending piece downloads & uploads
  private pendingPieceReqs = new Map<number, PendingPieceReq>();
  private activeUploads = new Map<string, ActiveUpload>();
  private nextReqId = 1;

  // Batched have_pieces broadcasts (reduces JSON frame overhead while keeping latency <20ms)
  private pendingHavePieces = new Map<string, { pieces: Set<number>; totalBytes: number; totalPieces: number }>();
  private haveFlushTimer: number | null = null;

  // RoomDO RPC waiters
  private nextClaimId = 1;
  private pendingClaims = new Map<number, { resolve: (res: ClaimResponse | null) => void; timer: number }>();
  private nextPlaylistReqId = 1;
  private pendingPlaylistReqs = new Map<number, { resolve: (res: PlaylistResponse | null) => void; timer: number }>();

  // Unified segment deduplication (shared between hls.js foreground & background prefetchers)
  private inflightSegments = new Map<string, InflightSegmentTask>();
  private foregroundLoads = 0;
  private foregroundIdleListeners = new Set<() => void>();

  // Playback context for smart neighbor matching & live lookahead prefetcher
  private playbackMode: PlaybackMode = 'live';
  private playbackSeq = 0;
  private currentEpoch = 0;
  private stickyEdgeUrl = '';

  // Live Lookahead Prefetcher state
  private liveQueue: { filename: string; seq: number; channelId: string; edgeNodes: string[] }[] = [];
  private livePrefetchActive = 0;
  private livePrefetchInProgress = new Set<string>();
  private livePrefetchCooldown = new Map<string, number>();

  // Telemetry
  private signalingConnected = false;
  private signalingEndpoint = '';
  private viewerCount = 1;
  private p2pDownloadedBytes = 0;
  private httpDownloadedBytes = 0;
  private p2pUploadedBytes = 0;
  private p2pSegments = 0;
  private httpSegments = 0;
  private activeEdgeNode = '';
  private roomStats: RoomSwarmStats = {
    viewerCount: 1,
    totalP2PBytes: 0,
    totalHttpBytes: 0,
    totalUploadedBytes: 0,
    p2pRatio: 0,
  };
  private chatMessages: ChatMessage[] = [];

  constructor(
    private readonly channelId: string,
    nickname: string,
    private readonly callbacks: P2PEngineCallbacks = {}
  ) {
    this.peerId = `web-${crypto.randomUUID().slice(0, 8)}`;
    this.nickname = nickname || `影迷-${this.peerId.slice(-4)}`;
  }

  start(): void {
    this.destroyed = false;
    this.connectSignaling();
    this.statsTimer = window.setInterval(() => {
      this.reportStatsToRoom();
      this.emitStats();
    }, 3000);
    this.maintTimer = window.setInterval(() => {
      this.maintainMesh();
    }, 4000);
  }

  destroy(): void {
    this.destroyed = true;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    if (this.statsTimer !== null) clearInterval(this.statsTimer);
    if (this.maintTimer !== null) clearInterval(this.maintTimer);
    if (this.haveFlushTimer !== null) clearTimeout(this.haveFlushTimer);

    for (const req of this.pendingPieceReqs.values()) {
      clearTimeout(req.timer);
      req.resolve({ ok: false, reason: 'closed' });
    }
    this.pendingPieceReqs.clear();

    for (const up of this.activeUploads.values()) {
      up.cancelled = true;
    }
    this.activeUploads.clear();

    for (const c of this.pendingClaims.values()) {
      clearTimeout(c.timer);
      c.resolve(null);
    }
    this.pendingClaims.clear();

    for (const p of this.pendingPlaylistReqs.values()) {
      clearTimeout(p.timer);
      p.resolve(null);
    }
    this.pendingPlaylistReqs.clear();

    for (const peer of this.peers.values()) {
      try {
        peer.dc?.close();
        peer.pc.close();
      } catch {
        // ignore
      }
    }
    this.peers.clear();
    this.segmentMeta.clear();
    this.segmentFullHolders.clear();
    this.segmentPieceHolders.clear();
    this.segmentListeners.clear();
    this.liveQueue = [];
    this.livePrefetchInProgress.clear();
    this.cache.clear();

    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }

  setPlaybackState(mode: PlaybackMode, seq: number, epoch?: number): void {
    this.playbackMode = mode;
    if (Number.isFinite(seq) && seq >= 0) {
      this.playbackSeq = seq;
    }
    if (typeof epoch === 'number' && Number.isFinite(epoch) && epoch > 0) {
      if (this.currentEpoch > 0 && epoch !== this.currentEpoch) {
        this.resetForNewEpoch(epoch);
      } else {
        this.currentEpoch = epoch;
      }
    }
  }

  private resetForNewEpoch(epoch: number): void {
    this.currentEpoch = epoch;
    this.cache.clear();
    this.segmentMeta.clear();
    this.segmentFullHolders.clear();
    this.segmentPieceHolders.clear();
    this.liveQueue = [];
    this.livePrefetchCooldown.clear();
  }

  setActiveEdgeNode(url: string): void {
    this.activeEdgeNode = url;
    this.emitStats();
  }

  setNickname(name: string): void {
    const trimmed = name.trim().slice(0, 24);
    if (trimmed && trimmed !== this.nickname) {
      this.nickname = trimmed;
      try {
        this.ws?.close();
      } catch {
        // ignore
      }
    }
  }

  sendChat(text: string, danmaku = true, epoch?: number, mediaTimeSec?: number): void {
    const clean = text.trim();
    if (!clean || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const payload: Record<string, unknown> = { type: 'chat', text: clean, danmaku };
    if (typeof epoch === 'number' && Number.isFinite(epoch) && epoch > 0) {
      payload.epoch = Math.floor(epoch);
    }
    if (typeof mediaTimeSec === 'number' && Number.isFinite(mediaTimeSec) && mediaTimeSec >= 0) {
      payload.mediaTimeSec = Math.round(mediaTimeSec * 10) / 10;
    }
    this.ws.send(JSON.stringify(payload));
  }

  beginForegroundLoad(): void {
    this.foregroundLoads += 1;
  }

  endForegroundLoad(): void {
    this.foregroundLoads = Math.max(0, this.foregroundLoads - 1);
    if (this.foregroundLoads === 0) {
      this.pumpLivePrefetch();
      for (const cb of this.foregroundIdleListeners) {
        try {
          cb();
        } catch {
          // ignore
        }
      }
    }
  }

  isForegroundLoading(): boolean {
    return this.foregroundLoads > 0;
  }

  onForegroundIdle(cb: () => void): () => void {
    this.foregroundIdleListeners.add(cb);
    return () => {
      this.foregroundIdleListeners.delete(cb);
    };
  }

  getCachedSegment(segmentId: string): ArrayBuffer | undefined {
    return this.cache.get(segmentId);
  }

  getOpenPeerIds(): string[] {
    const ids: string[] = [];
    for (const peer of this.peers.values()) {
      if (peer.dc && peer.dc.readyState === 'open') {
        ids.push(peer.peerId);
      }
    }
    return ids;
  }

  /**
   * Called whenever `index.m3u8` is parsed in LIVE mode.
   * Proactively prefetches upcoming segments (ahead of current playback seq) through the
   * RoomDO Swarm Coordinator + 64 KiB piece-level P2P engine, so segments diffuse across
   * browsers 10-12s BEFORE the video decoder needs them (giving 0ms cache hits!).
   */
  onLivePlaylistSegments(filenames: string[], channelId: string, edgeNodes: string[]): void {
    if (this.destroyed || this.playbackMode !== 'live' || filenames.length === 0) return;

    const now = Date.now();
    // On cold start (playbackSeq === 0), only consider segments from the liveSync point
    // (last 6 segments) forward so we never waste tiny server bandwidth on unplayed older segments.
    const windowFilenames = this.playbackSeq === 0 ? filenames.slice(-6) : filenames.slice(-10);
    const candidates = windowFilenames
      .map((filename) => ({ filename, seq: parseSeqFromFilename(filename) }))
      .filter((item) => {
        if (this.cache.has(item.filename)) return false;
        if (this.livePrefetchInProgress.has(item.filename)) return false;
        const cd = this.livePrefetchCooldown.get(item.filename);
        if (cd && cd > now) return false;
        // Skip segments at or behind current playback head
        if (this.playbackSeq > 0 && item.seq > 0 && item.seq <= this.playbackSeq) return false;
        return true;
      });

    // Order from nearest upcoming playback segment -> newest live edge so imminent segments warm first
    this.liveQueue = candidates.map((c) => ({
      filename: c.filename,
      seq: c.seq,
      channelId,
      edgeNodes,
    }));
    this.pumpLivePrefetch();
  }

  private pumpLivePrefetch(): void {
    if (this.destroyed || this.playbackMode !== 'live') return;
    if (this.isForegroundLoading()) return;
    while (this.livePrefetchActive < LIVE_PREFETCH_CONCURRENCY && this.liveQueue.length > 0) {
      if (this.isForegroundLoading()) break;
      const next = this.liveQueue.shift()!;
      if (this.cache.has(next.filename) || this.livePrefetchInProgress.has(next.filename)) {
        continue;
      }
      this.livePrefetchActive += 1;
      this.livePrefetchInProgress.add(next.filename);

      void this.acquireSegment(next.filename, {
        channelId: next.channelId,
        seq: next.seq,
        edgeNodes: next.edgeNodes,
        urgent: false,
      })
        .then((buf) => {
          if (!buf) {
            this.livePrefetchCooldown.set(next.filename, Date.now() + 2500);
          } else {
            this.livePrefetchCooldown.delete(next.filename);
          }
        })
        .catch(() => {
          this.livePrefetchCooldown.set(next.filename, Date.now() + 3000);
        })
        .finally(() => {
          this.livePrefetchInProgress.delete(next.filename);
          this.livePrefetchActive -= 1;
          if (!this.destroyed) {
            this.pumpLivePrefetch();
          }
        });
    }
  }

  /**
   * Room-shared playlist loader:
   * - Asks RoomDO first; if another viewer fetched index.m3u8 within 1.4s (or dvr.m3u8 within 8s),
   *   reuses the cached copy with ZERO HTTP requests to the tiny backend server!
   * - Otherwise fetches sequentially from ONE sticky edge node (failover on error only — no fan-out).
   */
  async acquirePlaylist(opts: AcquirePlaylistOptions): Promise<{ text: string; url: string; edgeUrl: string } | null> {
    const edges = Array.from(new Set(opts.edgeNodes.filter(Boolean)));
    const ordered = this.orderEdgesForSticky(edges);

    // 1. Try RoomDO shared playlist cache / single-fetcher lease
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const res = await this.requestPlaylistFromRoom(opts.kind, false);
      if (opts.signal?.aborted) return null;
      if (res?.action === 'cached' && res.text) {
        const edgeUrl = res.edgeUrl || ordered[0] || '';
        if (edgeUrl) this.setActiveEdgeNode(edgeUrl);
        return {
          text: res.text,
          url: rewriteToEdge(opts.originalUrl, edgeUrl),
          edgeUrl,
        };
      }
    }

    // 2. Elected as the single playlist fetcher (or signaling offline): sequential failover across edges
    for (const edge of ordered) {
      if (opts.signal?.aborted) return null;
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = window.setTimeout(() => ctrl.abort(), HTTP_PLAYLIST_TIMEOUT_MS);

      try {
        const targetUrl = rewriteToEdge(opts.originalUrl, edge);
        const resp = await fetch(targetUrl, { cache: 'no-store', signal: ctrl.signal });
        if (!resp.ok) continue;
        const text = await resp.text();
        if (!text || !text.includes('#EXTM3U')) continue;

        this.stickyEdgeUrl = edge;
        this.setActiveEdgeNode(edge);
        this.publishPlaylistToRoom(opts.kind, text, edge, false);
        return { text, url: targetUrl, edgeUrl: edge };
      } catch {
        // try next edge node sequentially
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      }
    }

    this.publishPlaylistToRoom(opts.kind, undefined, undefined, true);
    return null;
  }

  /**
   * Unified Swarm-Coordinated Segment Acquisition:
   * - Deduplicates concurrent calls from hls.js foreground & background prefetchers.
   * - Coordinates with RoomDO so AT MOST 1 browser downloads each new segment from the tiny server
   *   (fairly rotated across all viewers!), streaming 64 KiB pieces to the swarm in real time.
   * - Other browsers pull 64 KiB pieces in parallel via Rarest-First WebRTC swarming.
   */
  acquireSegment(segmentId: string, opts: AcquireSegmentOptions): Promise<ArrayBuffer | null> {
    const cached = this.cache.get(segmentId);
    if (cached && cached.byteLength > 0) {
      return Promise.resolve(cached);
    }

    const existing = this.inflightSegments.get(segmentId);
    if (existing) {
      if (opts.urgent && !existing.urgent) {
        existing.urgent = true;
        existing.onUrgentBump?.();
      }
      return existing.promise;
    }

    const task: InflightSegmentTask = {
      promise: Promise.resolve(null),
      urgent: opts.urgent,
    };

    const run = async (): Promise<ArrayBuffer | null> => {
      // 0. If open connected peers ALREADY have pieces or full segment, go straight into P2P swarm!
      if (this.hasAnyOpenPeerHolder(segmentId)) {
        const swarmRes = await this.fetchSegmentSwarm(segmentId, {
          maxWaitMs: task.urgent ? 6500 : 12000,
          initialWaitMs: task.urgent ? 2500 : 4500,
          isUrgent: () => task.urgent,
          signal: opts.signal,
        });
        if (swarmRes.data) return swarmRes.data;
        if (opts.signal?.aborted) return null;
      }

      // 1. Coordinate with RoomDO Swarm Coordinator (fair single-fetcher lease)
      let retried = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (opts.signal?.aborted || this.destroyed) return null;
        const alreadyCached = this.cache.get(segmentId);
        if (alreadyCached) return alreadyCached;

        const claim = await this.claimSegmentFromRoom(segmentId, task.urgent && attempt > 0, retried);
        if (opts.signal?.aborted || this.destroyed) return null;

        // If signaling is offline or RoomDO granted us the exclusive HTTP lease:
        if (!claim || claim.action === 'fetch_http') {
          return this.fetchSegmentHttpStreaming(segmentId, opts);
        }

        // Connect opportunistically to suggested seeders if we have spare peer slots
        if (claim.suggestPeers && claim.suggestPeers.length > 0 && this.peers.size < MAX_WEBRTC_PEERS) {
          for (const sp of claim.suggestPeers) {
            if (sp.peerId !== this.peerId && !this.peers.has(sp.peerId) && this.peers.size < MAX_WEBRTC_PEERS) {
              this.ensurePeerConnection(sp.peerId, sp.nickname, true);
            }
          }
        }

        if (claim.action === 'defer') {
          retried = true;
          const waitMs = Math.max(180, Math.min(600, claim.retryAfterMs || 320));
          const gotPeerHave = await this.waitForSegmentWake(segmentId, waitMs, opts.signal);
          if (opts.signal?.aborted) return null;
          if (gotPeerHave && this.hasAnyOpenPeerHolder(segmentId)) {
            const swarmRes = await this.fetchSegmentSwarm(segmentId, {
              maxWaitMs: task.urgent ? 6500 : 12000,
              initialWaitMs: task.urgent ? 2500 : 4500,
              isUrgent: () => task.urgent,
              signal: opts.signal,
            });
            if (swarmRes.data) return swarmRes.data;
          }
          continue;
        }

        if (claim.action === 'p2p' || claim.action === 'wait_p2p') {
          const swarmRes = await this.fetchSegmentSwarm(segmentId, {
            maxWaitMs: task.urgent ? 7000 : 13000,
            initialWaitMs: task.urgent ? 3000 : 6000,
            isUrgent: () => task.urgent,
            signal: opts.signal,
          });
          if (swarmRes.data) return swarmRes.data;
          if (opts.signal?.aborted) return null;

          // If the HTTP seeder died/released lease, immediately re-claim so another peer takes over!
          if (swarmRes.reason === 'lease_released') {
            retried = true;
            continue;
          }

          // Background prefetchers NEVER dogpile the tiny server when another peer is already fetching
          if (!task.urgent) {
            return null;
          }

          // Urgent foreground playback fallback: re-claim urgently, then HTTP fallback so video never stalls
          retried = true;
          continue;
        }
      }

      // Final emergency safety net for urgent foreground playback
      if (task.urgent && !opts.signal?.aborted && !this.destroyed) {
        return this.fetchSegmentHttpStreaming(segmentId, opts);
      }
      return null;
    };

    task.promise = run().finally(() => {
      this.inflightSegments.delete(segmentId);
    });
    this.inflightSegments.set(segmentId, task);
    return task.promise;
  }

  /**
   * Downloads a segment from a single HTTP edge node using `ReadableStream` chunked reading.
   * As soon as each 64 KiB piece arrives from the server, it is immediately published to open
   * WebRTC neighbors so the entire swarm downloads in pipeline while the server sends it ONCE.
   */
  private async fetchSegmentHttpStreaming(
    segmentId: string,
    opts: AcquireSegmentOptions
  ): Promise<ArrayBuffer | null> {
    const edges = Array.from(new Set(opts.edgeNodes.filter(Boolean)));
    if (edges.length === 0) {
      this.releaseClaimToRoom(segmentId);
      return null;
    }

    // Spread different segments across available edge nodes without dogpiling
    const offset = edges.length > 1 ? Math.abs(opts.seq) % edges.length : 0;
    const ordered = [...edges.slice(offset), ...edges.slice(0, offset)];

    for (const edge of ordered) {
      if (opts.signal?.aborted || this.destroyed) {
        this.releaseClaimToRoom(segmentId);
        return null;
      }

      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = window.setTimeout(() => ctrl.abort(), HTTP_SEGMENT_TIMEOUT_MS);

      try {
        const targetUrl = opts.segmentUrl
          ? rewriteToEdge(opts.segmentUrl, edge)
          : `${edge.replace(/\/+$/, '')}/hls/${encodeURIComponent(opts.channelId)}/${encodeURIComponent(segmentId)}`;

        const resp = await fetch(targetUrl, { signal: ctrl.signal });
        if (!resp.ok) continue;

        const contentLength = Number(resp.headers.get('content-length') || '0');
        let completedBuf: ArrayBuffer | null = null;

        if (contentLength > 0 && contentLength <= 32 * 1024 * 1024 && resp.body) {
          const partial = this.cache.initPartial(segmentId, contentLength);
          this.segmentMeta.set(segmentId, {
            totalBytes: contentLength,
            totalPieces: partial.totalPieces,
          });
          // Tell RoomDO streaming has begun so waiters know pieces are incoming
          this.sendRoomHave(segmentId, true, contentLength, partial.totalPieces);

          const reader = resp.body.getReader();
          let written = 0;
          let nextReadyPiece = 0;

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;

            const remaining = contentLength - written;
            const copyLen = Math.min(value.byteLength, remaining);
            if (copyLen > 0) {
              partial.buffer.set(value.subarray(0, copyLen), written);
              written += copyLen;

              // Immediately seed every completed 64 KiB piece to WebRTC neighbors!
              while (nextReadyPiece < partial.totalPieces) {
                const pieceEnd = Math.min((nextReadyPiece + 1) * PIECE_SIZE, contentLength);
                if (written < pieceEnd) break;
                const res = this.cache.markPartialPieceReady(segmentId, nextReadyPiece);
                this.queueHavePieceBroadcast(segmentId, nextReadyPiece, contentLength, partial.totalPieces);
                nextReadyPiece += 1;
                if (res.completed && res.buffer) {
                  completedBuf = res.buffer;
                }
              }
              if (completedBuf) {
                void reader.cancel().catch(() => {});
                break;
              }
            }
          }

          if (completedBuf || written === contentLength) {
            if (!completedBuf) {
              completedBuf = partial.buffer.buffer as ArrayBuffer;
              this.cache.set(segmentId, completedBuf);
            }
          } else {
            // Truncated stream — retry next edge
            continue;
          }
        } else {
          const buf = await resp.arrayBuffer();
          if (!buf.byteLength) continue;
          this.cache.set(segmentId, buf);
          completedBuf = buf;
        }

        if (completedBuf && completedBuf.byteLength > 0) {
          this.setActiveEdgeNode(edge);
          this.recordHttpDownload(segmentId, completedBuf);
          return completedBuf;
        }
      } catch {
        // try next edge sequentially
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      }
    }

    this.releaseClaimToRoom(segmentId);
    return null;
  }

  /**
   * BitTorrent-style Rarest-First Parallel Piece Swarm Downloader.
   * Pulls 64 KiB pieces concurrently from multiple open WebRTC peers with:
   * - Load-balanced peer scoring (throughput + inflight count + timeout penalty)
   * - Immediate `nack(busy)` failover (<20ms) instead of hanging until timeout
   * - Immediate `cancel` frames on timeout/hedge win to stop wasting sender upload bandwidth
   * - Streaming relay: every received piece is immediately advertised to neighbors via `have_pieces`
   */
  private fetchSegmentSwarm(
    segmentId: string,
    opts: {
      maxWaitMs: number;
      initialWaitMs: number;
      isUrgent: () => boolean;
      signal?: AbortSignal;
    }
  ): Promise<{ data: ArrayBuffer | null; reason: 'completed' | 'lease_released' | 'no_progress' | 'timeout' | 'aborted' }> {
    const cached = this.cache.get(segmentId);
    if (cached) {
      return Promise.resolve({ data: cached, reason: 'completed' });
    }

    return new Promise((resolve) => {
      const startTs = Date.now();
      let lastProgressTs = startTs;
      let finished = false;
      let wakeTimer: number | null = null;
      let p2pBytesThisSeg = 0;

      // Track active piece requests in this session (supports endgame hedging up to 2 peers)
      const activePieces = new Map<number, { reqIds: number[]; peers: Set<string>; startedAt: number }>();

      const cleanup = () => {
        if (wakeTimer !== null) {
          clearTimeout(wakeTimer);
          wakeTimer = null;
        }
        unsub();
        opts.signal?.removeEventListener('abort', onAbort);
        // Cancel any remaining in-flight piece requests owned by this session
        for (const entry of activePieces.values()) {
          for (const reqId of entry.reqIds) {
            this.cancelPieceRequest(reqId);
          }
        }
        activePieces.clear();
      };

      const done = (
        data: ArrayBuffer | null,
        reason: 'completed' | 'lease_released' | 'no_progress' | 'timeout' | 'aborted'
      ) => {
        if (finished) return;
        finished = true;
        cleanup();
        if (data && reason === 'completed') {
          this.recordP2PDownload(segmentId, data, p2pBytesThisSeg || data.byteLength);
        }
        resolve({ data, reason });
      };

      const onAbort = () => done(null, 'aborted');
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      const unsub = this.onSegmentEvent(segmentId, (ev) => {
        if (finished) return;
        if (ev.type === 'lease_released' && activePieces.size === 0 && !this.hasAnyOpenPeerHolder(segmentId)) {
          done(null, 'lease_released');
          return;
        }
        scheduleTick(0);
      });

      const scheduleTick = (delayMs: number) => {
        if (finished) return;
        if (wakeTimer !== null) clearTimeout(wakeTimer);
        wakeTimer = window.setTimeout(() => {
          wakeTimer = null;
          tick();
        }, delayMs);
      };

      const tick = () => {
        if (finished) return;
        if (this.destroyed || opts.signal?.aborted) {
          done(null, 'aborted');
          return;
        }

        const alreadyFull = this.cache.get(segmentId);
        if (alreadyFull) {
          done(alreadyFull, 'completed');
          return;
        }

        const now = Date.now();
        const elapsed = now - startTs;
        const existingPartial = this.cache.getPartial(segmentId);
        const makingActiveProgress =
          Boolean(existingPartial && existingPartial.receivedCount > 0) && now - lastProgressTs < 2200;
        const baseBudget = opts.isUrgent() ? Math.min(opts.maxWaitMs, 7500) : opts.maxWaitMs;
        const hardBudget = makingActiveProgress ? Math.max(baseBudget, HTTP_SEGMENT_TIMEOUT_MS) : baseBudget;
        if (elapsed >= hardBudget) {
          done(null, 'timeout');
          return;
        }

        const meta = this.segmentMeta.get(segmentId) || this.cache.getMeta(segmentId);
        if (!meta) {
          const initWait = opts.isUrgent() ? Math.min(opts.initialWaitMs, 2600) : opts.initialWaitMs;
          if (elapsed >= initWait) {
            done(null, 'no_progress');
            return;
          }
          scheduleTick(Math.min(250, initWait - elapsed));
          return;
        }

        const partial = this.cache.initPartial(segmentId, meta.totalBytes);
        const missingPieces: number[] = [];
        for (let i = 0; i < partial.totalPieces; i++) {
          if (partial.have[i] === 0) {
            missingPieces.push(i);
          }
        }

        if (missingPieces.length === 0) {
          const fullBuf = partial.buffer.buffer as ArrayBuffer;
          this.cache.set(segmentId, fullBuf);
          done(fullBuf, 'completed');
          return;
        }

        // Check stall / no-progress timeout
        const idleMs = now - lastProgressTs;
        const stallLimit = partial.receivedCount === 0
          ? (opts.isUrgent() ? Math.min(opts.initialWaitMs, 2800) : opts.initialWaitMs)
          : (opts.isUrgent() ? 2600 : 4500);
        if (idleMs >= stallLimit && activePieces.size === 0) {
          done(null, 'no_progress');
          return;
        }
        if (idleMs >= stallLimit + 1800) {
          done(null, 'no_progress');
          return;
        }

        // Count total in-flight requests across this session
        let totalInflight = 0;
        for (const entry of activePieces.values()) {
          totalInflight += entry.reqIds.length;
        }

        // Build candidate pieces (missing & not yet requested, OR eligible for endgame hedge)
        const isEndgame = missingPieces.length <= 2;
        const candidates: { pieceIndex: number; peers: PeerConn[] }[] = [];

        for (const pieceIndex of missingPieces) {
          const existing = activePieces.get(pieceIndex);
          if (existing) {
            // Endgame hedging: if a final piece has been in-flight > 650ms, race a 2nd peer
            if (!isEndgame || existing.peers.size >= 2 || now - existing.startedAt < 650) {
              continue;
            }
          }
          const holders = this.getAvailablePeersForPiece(segmentId, pieceIndex, existing?.peers);
          if (holders.length > 0) {
            candidates.push({ pieceIndex, peers: holders });
          }
        }

        // Rarest-First ordering with random tie-breaker so peers naturally spread across pieces!
        for (let i = candidates.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
        }
        candidates.sort((a, b) => a.peers.length - b.peers.length);

        for (const cand of candidates) {
          if (totalInflight >= MAX_PARALLEL_PIECE_REQS) break;

          // Re-filter peers whose inflightReqs might have just reached MAX_INFLIGHT_PER_PEER
          const eligible = cand.peers.filter((p) => p.inflightReqs < MAX_INFLIGHT_PER_PEER && p.busyUntil <= now);
          if (eligible.length === 0) continue;

          // Score peers by EWMA throughput balanced by current inflight requests + jitter
          let bestPeer = eligible[0];
          let bestScore = -1;
          for (const p of eligible) {
            const score =
              (p.ewmaBps / (1 + p.inflightReqs * 2.5)) /
              (1 + p.recentTimeouts * 1.5) *
              (0.85 + Math.random() * 0.3);
            if (score > bestScore) {
              bestScore = score;
              bestPeer = p;
            }
          }

          const entry = activePieces.get(cand.pieceIndex) || {
            reqIds: [],
            peers: new Set<string>(),
            startedAt: now,
          };
          activePieces.set(cand.pieceIndex, entry);

          const pieceTimeoutMs = Math.max(
            1200,
            Math.min(3500, Math.round((PIECE_SIZE / Math.max(bestPeer.ewmaBps, 64 * 1024)) * 3200))
          );

          const { reqId, promise } = this.requestPieceFromPeer(
            bestPeer,
            segmentId,
            cand.pieceIndex,
            pieceTimeoutMs
          );
          if (reqId === 0) continue;

          entry.reqIds.push(reqId);
          entry.peers.add(bestPeer.peerId);
          totalInflight += 1;

          void promise.then((res) => {
            if (finished) return;

            const curEntry = activePieces.get(cand.pieceIndex);
            if (curEntry) {
              curEntry.reqIds = curEntry.reqIds.filter((id) => id !== reqId);
              curEntry.peers.delete(bestPeer.peerId);
              if (curEntry.reqIds.length === 0) {
                activePieces.delete(cand.pieceIndex);
              }
            }

            if (res.ok && res.data) {
              lastProgressTs = Date.now();
              // Cancel any hedged duplicate requests for this same piece
              const leftover = activePieces.get(cand.pieceIndex);
              if (leftover) {
                for (const otherId of leftover.reqIds) {
                  this.cancelPieceRequest(otherId);
                }
                activePieces.delete(cand.pieceIndex);
              }

              const stored = this.cache.setPiece(segmentId, meta.totalBytes, cand.pieceIndex, res.data);
              if (stored.isNew) {
                p2pBytesThisSeg += res.data.byteLength;
                // Immediately relay this piece to all other open neighbors!
                this.queueHavePieceBroadcast(segmentId, cand.pieceIndex, meta.totalBytes, meta.totalPieces);
              }
              if (stored.completed && stored.buffer) {
                done(stored.buffer, 'completed');
                return;
              }
            } else if (res.reason === 'busy') {
              bestPeer.busyUntil = Date.now() + 300;
            } else if (res.reason === 'missing') {
              this.removePeerPieceAvailability(segmentId, cand.pieceIndex, bestPeer.peerId);
            } else if (res.reason === 'timeout') {
              bestPeer.recentTimeouts = Math.min(5, bestPeer.recentTimeouts + 1);
            }

            scheduleTick(0);
          });
        }

        // Schedule next wakeup for busy backoff expiry / endgame hedge / stall check
        scheduleTick(220);
      };

      tick();
    });
  }

  private getAvailablePeersForPiece(
    segmentId: string,
    pieceIndex: number,
    excludePeers?: Set<string>
  ): PeerConn[] {
    const now = Date.now();
    const result: PeerConn[] = [];
    const seen = new Set<string>();

    const checkAndAdd = (peerId: string) => {
      if (seen.has(peerId) || excludePeers?.has(peerId)) return;
      const conn = this.peers.get(peerId);
      if (!conn || !conn.dc || conn.dc.readyState !== 'open') return;
      if (conn.inflightReqs >= MAX_INFLIGHT_PER_PEER || conn.busyUntil > now) return;
      seen.add(peerId);
      result.push(conn);
    };

    const fullSet = this.segmentFullHolders.get(segmentId);
    if (fullSet) {
      for (const pid of fullSet) checkAndAdd(pid);
    }
    const pieceMap = this.segmentPieceHolders.get(segmentId);
    const pieceSet = pieceMap?.get(pieceIndex);
    if (pieceSet) {
      for (const pid of pieceSet) checkAndAdd(pid);
    }
    return result;
  }

  private hasAnyOpenPeerHolder(segmentId: string): boolean {
    const fullSet = this.segmentFullHolders.get(segmentId);
    if (fullSet) {
      for (const pid of fullSet) {
        const c = this.peers.get(pid);
        if (c?.dc?.readyState === 'open') return true;
      }
    }
    const pieceMap = this.segmentPieceHolders.get(segmentId);
    if (pieceMap) {
      for (const set of pieceMap.values()) {
        for (const pid of set) {
          const c = this.peers.get(pid);
          if (c?.dc?.readyState === 'open') return true;
        }
      }
    }
    return false;
  }

  private removePeerPieceAvailability(segmentId: string, pieceIndex: number, peerId: string): void {
    this.segmentFullHolders.get(segmentId)?.delete(peerId);
    this.segmentPieceHolders.get(segmentId)?.get(pieceIndex)?.delete(peerId);
  }

  private requestPieceFromPeer(
    peer: PeerConn,
    segmentId: string,
    pieceIndex: number,
    timeoutMs: number
  ): {
    reqId: number;
    promise: Promise<{ ok: boolean; data?: Uint8Array; reason?: 'missing' | 'busy' | 'timeout' | 'closed' }>;
  } {
    if (!peer.dc || peer.dc.readyState !== 'open') {
      return { reqId: 0, promise: Promise.resolve({ ok: false, reason: 'closed' }) };
    }

    const reqId = this.nextReqId++;
    peer.inflightReqs += 1;

    const promise = new Promise<{
      ok: boolean;
      data?: Uint8Array;
      reason?: 'missing' | 'busy' | 'timeout' | 'closed';
    }>((resolve) => {
      const timer = window.setTimeout(() => {
        const pending = this.pendingPieceReqs.get(reqId);
        if (!pending) return;
        this.pendingPieceReqs.delete(reqId);
        peer.inflightReqs = Math.max(0, peer.inflightReqs - 1);
        // Tell sender to abort sending remaining frames of this piece immediately!
        this.sendControl(peer, { type: 'cancel', reqId });
        resolve({ ok: false, reason: 'timeout' });
      }, timeoutMs);

      this.pendingPieceReqs.set(reqId, {
        reqId,
        segmentId,
        pieceIndex,
        peerId: peer.peerId,
        startedAt: performance.now(),
        totalBytes: 0,
        buffer: null,
        receivedBytes: 0,
        receivedOffsets: new Set<number>(),
        timer,
        resolve,
      });

      const ok = this.sendControl(peer, {
        type: 'req_piece',
        reqId,
        segmentId,
        pieceIndex,
      });
      if (!ok) {
        clearTimeout(timer);
        this.pendingPieceReqs.delete(reqId);
        peer.inflightReqs = Math.max(0, peer.inflightReqs - 1);
        resolve({ ok: false, reason: 'closed' });
      }
    });

    return { reqId, promise };
  }

  private cancelPieceRequest(reqId: number): void {
    const pending = this.pendingPieceReqs.get(reqId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingPieceReqs.delete(reqId);
    const peer = this.peers.get(pending.peerId);
    if (peer) {
      peer.inflightReqs = Math.max(0, peer.inflightReqs - 1);
      this.sendControl(peer, { type: 'cancel', reqId });
    }
    pending.resolve({ ok: false, reason: 'closed' });
  }

  recordHttpDownload(segmentId: string, data: ArrayBuffer): void {
    this.httpDownloadedBytes += data.byteLength;
    this.httpSegments += 1;
    this.announceHaveFull(segmentId, data);
    this.emitStats();
  }

  recordP2PDownload(segmentId: string, data: ArrayBuffer, p2pBytes?: number): void {
    this.p2pDownloadedBytes += p2pBytes ?? data.byteLength;
    this.p2pSegments += 1;
    this.announceHaveFull(segmentId, data);
    this.emitStats();
  }

  private announceHaveFull(segmentId: string, data: ArrayBuffer): void {
    this.cache.set(segmentId, data);
    const totalBytes = data.byteLength;
    const totalPieces = Math.max(1, Math.ceil(totalBytes / PIECE_SIZE));
    this.segmentMeta.set(segmentId, { totalBytes, totalPieces });

    // Notify RoomDO (clears lease & wakes waiters — no O(N^2) flood!)
    this.sendRoomHave(segmentId, false, totalBytes, totalPieces);

    // Broadcast full HAVE directly over open WebRTC DataChannels
    const msg: PeerControlMessage = {
      type: 'have_full',
      segmentId,
      totalBytes,
      totalPieces,
    };
    const encoded = JSON.stringify(msg);
    for (const peer of this.peers.values()) {
      if (peer.dc && peer.dc.readyState === 'open') {
        try {
          peer.dc.send(encoded);
        } catch {
          // ignore
        }
      }
    }
  }

  private queueHavePieceBroadcast(
    segmentId: string,
    pieceIndex: number,
    totalBytes: number,
    totalPieces: number
  ): void {
    let entry = this.pendingHavePieces.get(segmentId);
    if (!entry) {
      entry = { pieces: new Set<number>(), totalBytes, totalPieces };
      this.pendingHavePieces.set(segmentId, entry);
    }
    entry.pieces.add(pieceIndex);

    // Flush piece 0 immediately so waiting peers wake up with 0ms delay!
    if (pieceIndex === 0) {
      this.flushHavePieces();
      return;
    }

    if (this.haveFlushTimer === null) {
      this.haveFlushTimer = window.setTimeout(() => {
        this.haveFlushTimer = null;
        this.flushHavePieces();
      }, 20);
    }
  }

  private flushHavePieces(): void {
    if (this.pendingHavePieces.size === 0) return;
    const batch = Array.from(this.pendingHavePieces.entries());
    this.pendingHavePieces.clear();

    for (const [segmentId, info] of batch) {
      if (info.pieces.size === 0) continue;
      const msg: PeerControlMessage = {
        type: 'have_pieces',
        segmentId,
        pieces: Array.from(info.pieces),
        totalBytes: info.totalBytes,
        totalPieces: info.totalPieces,
      };
      const encoded = JSON.stringify(msg);
      for (const peer of this.peers.values()) {
        if (peer.dc && peer.dc.readyState === 'open') {
          try {
            peer.dc.send(encoded);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  private sendRoomHave(segmentId: string, partial: boolean, totalBytes: number, totalPieces: number): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(
        JSON.stringify({
          type: 'have',
          segmentId,
          partial,
          totalBytes,
          totalPieces,
        })
      );
    } catch {
      // ignore
    }
  }

  private claimSegmentFromRoom(
    segmentId: string,
    urgent: boolean,
    retried: boolean
  ): Promise<ClaimResponse | null> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      const claimId = this.nextClaimId++;
      const timer = window.setTimeout(() => {
        this.pendingClaims.delete(claimId);
        resolve(null);
      }, 1500);

      this.pendingClaims.set(claimId, { resolve, timer });
      try {
        this.ws!.send(
          JSON.stringify({
            type: 'claim_segment',
            claimId,
            segmentId,
            openPeers: this.getOpenPeerIds(),
            urgent,
            retried,
            epoch: this.currentEpoch || undefined,
          })
        );
      } catch {
        clearTimeout(timer);
        this.pendingClaims.delete(claimId);
        resolve(null);
      }
    });
  }

  private releaseClaimToRoom(segmentId: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify({ type: 'release_claim', segmentId }));
    } catch {
      // ignore
    }
  }

  private requestPlaylistFromRoom(kind: 'live' | 'dvr', forceHttp: boolean): Promise<PlaylistResponse | null> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      const reqId = this.nextPlaylistReqId++;
      const timer = window.setTimeout(() => {
        this.pendingPlaylistReqs.delete(reqId);
        resolve(null);
      }, 1800);

      this.pendingPlaylistReqs.set(reqId, { resolve, timer });
      try {
        this.ws!.send(
          JSON.stringify({
            type: 'playlist_req',
            reqId,
            kind,
            forceHttp,
            epoch: this.currentEpoch || undefined,
          })
        );
      } catch {
        clearTimeout(timer);
        this.pendingPlaylistReqs.delete(reqId);
        resolve(null);
      }
    });
  }

  private publishPlaylistToRoom(
    kind: 'live' | 'dvr',
    text: string | undefined,
    edgeUrl: string | undefined,
    failed: boolean
  ): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(
        JSON.stringify({
          type: 'playlist_pub',
          kind,
          text,
          edgeUrl,
          failed,
          epoch: this.currentEpoch || undefined,
        })
      );
    } catch {
      // ignore
    }
  }

  private orderEdgesForSticky(edges: string[]): string[] {
    if (edges.length <= 1) return edges.length === 1 ? edges : [''];
    if (this.stickyEdgeUrl && edges.includes(this.stickyEdgeUrl)) {
      return [this.stickyEdgeUrl, ...edges.filter((e) => e !== this.stickyEdgeUrl)];
    }
    const idx = hashString(this.peerId) % edges.length;
    return [...edges.slice(idx), ...edges.slice(0, idx)];
  }

  private onSegmentEvent(segmentId: string, cb: (ev: SwarmEvent) => void): () => void {
    let set = this.segmentListeners.get(segmentId);
    if (!set) {
      set = new Set();
      this.segmentListeners.set(segmentId, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) {
        this.segmentListeners.delete(segmentId);
      }
    };
  }

  private emitSegmentEvent(segmentId: string, ev: SwarmEvent): void {
    const set = this.segmentListeners.get(segmentId);
    if (!set) return;
    for (const cb of set) {
      try {
        cb(ev);
      } catch {
        // ignore
      }
    }
  }

  private waitForSegmentWake(segmentId: string, ms: number, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (woke: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsub();
        signal?.removeEventListener('abort', onAbort);
        resolve(woke);
      };
      const onAbort = () => finish(false);
      const timer = window.setTimeout(() => finish(false), ms);
      const unsub = this.onSegmentEvent(segmentId, (ev) => {
        if (ev.type === 'have' || ev.type === 'segment_ready') {
          finish(true);
        }
      });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private maintainMesh(): void {
    if (this.destroyed) return;
    const now = Date.now();
    const toRemove: string[] = [];

    for (const [peerId, conn] of this.peers.entries()) {
      const dcState = conn.dc?.readyState;
      const pcState = conn.pc.connectionState;
      const iceState = conn.pc.iceConnectionState;

      if (pcState === 'failed' || pcState === 'closed' || iceState === 'failed' || iceState === 'closed') {
        toRemove.push(peerId);
        continue;
      }

      if (dcState !== 'open' && now - conn.createdAt > 12_000) {
        toRemove.push(peerId);
        continue;
      }

      if (pcState === 'disconnected' || iceState === 'disconnected') {
        if (conn.disconnectedAt === null) {
          conn.disconnectedAt = now;
        } else if (now - conn.disconnectedAt > 5000) {
          toRemove.push(peerId);
        }
      } else {
        conn.disconnectedAt = null;
      }
    }

    for (const pid of toRemove) {
      this.removePeer(pid);
    }

    const openPeers = this.getOpenPeerIds();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      // Report current playback state & open degree so RoomDO keeps neighbor matching optimal
      this.ws.send(
        JSON.stringify({
          type: 'peer_state',
          mode: this.playbackMode,
          seq: this.playbackSeq,
          openPeers,
        })
      );

      // Heal sparse mesh automatically when peers leave or ICE fails
      if (this.peers.size < TARGET_WEBRTC_PEERS && this.viewerCount > this.peers.size + 1) {
        this.ws.send(
          JSON.stringify({
            type: 'need_peers',
            exclude: Array.from(this.peers.keys()),
            mode: this.playbackMode,
            seq: this.playbackSeq,
          })
        );
      }
    }
  }

  private connectSignaling(): void {
    if (this.destroyed) return;
    const { signalingUrl } = getEndpointConfig();
    this.signalingEndpoint = `${toWebSocketUrl(signalingUrl)}/ws/room/${encodeURIComponent(this.channelId)}`;
    const wsUrl = `${toWebSocketUrl(signalingUrl)}/ws/room/${encodeURIComponent(
      this.channelId
    )}?peerId=${encodeURIComponent(this.peerId)}&nickname=${encodeURIComponent(this.nickname)}`;

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      this.signalingConnected = true;
      this.emitStats();
      // Announce our current playback context & recent cached segments
      ws.send(
        JSON.stringify({
          type: 'peer_state',
          mode: this.playbackMode,
          seq: this.playbackSeq,
          openPeers: this.getOpenPeerIds(),
        })
      );
      for (const meta of this.cache.listRecentMeta(25)) {
        ws.send(
          JSON.stringify({
            type: 'have',
            segmentId: meta.segmentId,
            partial: false,
            totalBytes: meta.totalBytes,
            totalPieces: meta.totalPieces,
          })
        );
      }
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as Record<string, unknown>;
        this.handleSignalingMessage(msg);
      } catch {
        // ignore malformed frames
      }
    };

    ws.onclose = () => {
      this.signalingConnected = false;
      // Fail pending RPCs immediately so playback falls back cleanly without waiting
      for (const c of this.pendingClaims.values()) {
        clearTimeout(c.timer);
        c.resolve(null);
      }
      this.pendingClaims.clear();
      for (const p of this.pendingPlaylistReqs.values()) {
        clearTimeout(p.timer);
        p.resolve(null);
      }
      this.pendingPlaylistReqs.clear();

      this.emitStats();
      if (!this.destroyed) {
        this.reconnectTimer = window.setTimeout(() => this.connectSignaling(), 2500);
      }
    };

    ws.onerror = () => {
      // onclose triggers reconnect
    };
  }

  private handleSignalingMessage(msg: Record<string, unknown>): void {
    switch (msg.type) {
      case 'welcome': {
        this.viewerCount = Number(msg.viewerCount || 1);
        if (msg.roomStats) {
          this.roomStats = msg.roomStats as RoomSwarmStats;
        }
        const recentChat = (msg.recentChat as ChatMessage[] | undefined) || [];
        this.chatMessages = recentChat;
        this.callbacks.onChat?.(this.chatMessages);

        const swarmHave = (msg.swarmHave as Record<string, string[]> | undefined) || {};
        for (const [segId, holders] of Object.entries(swarmHave)) {
          const set = this.segmentFullHolders.get(segId) || new Set<string>();
          for (const pid of holders) set.add(pid);
          this.segmentFullHolders.set(segId, set);
        }

        const suggested =
          (msg.suggestedPeers as { peerId: string; nickname: string }[] | undefined) || [];
        for (const p of suggested) {
          if (this.peers.size < TARGET_WEBRTC_PEERS) {
            this.ensurePeerConnection(p.peerId, p.nickname, true);
          }
        }
        this.emitStats();
        break;
      }

      case 'peer_suggestions': {
        const peers = (msg.peers as { peerId: string; nickname: string }[] | undefined) || [];
        for (const p of peers) {
          if (this.peers.size >= TARGET_WEBRTC_PEERS) break;
          if (p.peerId && p.peerId !== this.peerId && !this.peers.has(p.peerId)) {
            this.ensurePeerConnection(p.peerId, p.nickname, true);
          }
        }
        break;
      }

      case 'peer_joined': {
        this.viewerCount = Number(msg.viewerCount || this.viewerCount);
        const peerId = String(msg.peerId || '');
        const nickname = String(msg.nickname || '影迷');
        if (peerId && peerId !== this.peerId && this.peers.size < TARGET_WEBRTC_PEERS) {
          if (this.peerId < peerId) {
            this.ensurePeerConnection(peerId, nickname, true);
          }
        }
        this.emitStats();
        break;
      }

      case 'peer_left': {
        this.viewerCount = Number(msg.viewerCount || Math.max(1, this.viewerCount - 1));
        const peerId = String(msg.peerId || '');
        this.removePeer(peerId);
        this.emitStats();
        break;
      }

      case 'claim_res': {
        const claimId = Number(msg.claimId || 0);
        const pending = this.pendingClaims.get(claimId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingClaims.delete(claimId);
          const segId = String(msg.segmentId || '');
          const meta = msg.meta as { totalBytes?: number; totalPieces?: number } | undefined;
          if (segId && meta && typeof meta.totalBytes === 'number' && meta.totalBytes > 0 && typeof meta.totalPieces === 'number' && meta.totalPieces > 0) {
            this.segmentMeta.set(segId, { totalBytes: meta.totalBytes, totalPieces: meta.totalPieces });
          }
          pending.resolve({
            action: String(msg.action || 'fetch_http') as ClaimResponse['action'],
            holders: msg.holders as string[] | undefined,
            fetchers: msg.fetchers as string[] | undefined,
            suggestPeers: msg.suggestPeers as { peerId: string; nickname: string }[] | undefined,
            retryAfterMs: typeof msg.retryAfterMs === 'number' ? msg.retryAfterMs : undefined,
            leaseMs: typeof msg.leaseMs === 'number' ? msg.leaseMs : undefined,
            meta: meta && meta.totalBytes && meta.totalPieces ? { totalBytes: meta.totalBytes, totalPieces: meta.totalPieces } : undefined,
          });
        }
        break;
      }

      case 'playlist_res': {
        const reqId = Number(msg.reqId || 0);
        const pending = this.pendingPlaylistReqs.get(reqId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingPlaylistReqs.delete(reqId);
          pending.resolve({
            action: String(msg.action || 'fetch_http') as PlaylistResponse['action'],
            text: typeof msg.text === 'string' ? msg.text : undefined,
            edgeUrl: typeof msg.edgeUrl === 'string' ? msg.edgeUrl : undefined,
            ageMs: typeof msg.ageMs === 'number' ? msg.ageMs : undefined,
          });
        }
        break;
      }

      case 'segment_ready': {
        const segId = String(msg.segmentId || '');
        const peerId = String(msg.peerId || '');
        const partial = Boolean(msg.partial);
        const totalBytes = Number(msg.totalBytes || 0);
        const totalPieces = Number(msg.totalPieces || 0);
        if (segId && totalBytes > 0 && totalPieces > 0) {
          this.segmentMeta.set(segId, { totalBytes, totalPieces });
        }
        if (segId && peerId && !partial) {
          const set = this.segmentFullHolders.get(segId) || new Set<string>();
          set.add(peerId);
          this.segmentFullHolders.set(segId, set);
        }
        if (segId) {
          this.emitSegmentEvent(segId, { type: 'segment_ready', peerId });
        }
        break;
      }

      case 'lease_released': {
        const segId = String(msg.segmentId || '');
        if (segId) {
          this.emitSegmentEvent(segId, { type: 'lease_released' });
        }
        break;
      }

      case 'signal': {
        void this.handleWebRTCSignal(
          String(msg.fromPeerId || ''),
          String(msg.fromNickname || '影迷'),
          String(msg.signalType || ''),
          msg.payload
        );
        break;
      }

      case 'chat': {
        const chatMsg = msg.message as ChatMessage | undefined;
        if (chatMsg) {
          this.chatMessages = [...this.chatMessages.slice(-99), chatMsg];
          this.callbacks.onChat?.(this.chatMessages, chatMsg);
        }
        break;
      }

      case 'room_stats': {
        if (msg.roomStats) {
          this.roomStats = msg.roomStats as RoomSwarmStats;
          this.emitStats();
        }
        break;
      }
    }
  }

  private ensurePeerConnection(peerId: string, nickname: string, initiator: boolean): PeerConn {
    const existing = this.peers.get(peerId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const conn: PeerConn = {
      peerId,
      nickname,
      pc,
      dc: null,
      pendingIce: [],
      createdAt: Date.now(),
      disconnectedAt: null,
      chunksShared: 0,
      inflightReqs: 0,
      ewmaBps: 512 * 1024, // optimistic 512 KB/s initial estimate
      busyUntil: 0,
      recentTimeouts: 0,
    };
    this.peers.set(peerId, conn);

    pc.onicecandidate = (ev) => {
      if (ev.candidate && this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(
          JSON.stringify({
            type: 'signal',
            targetPeerId: peerId,
            signalType: 'ice',
            payload: ev.candidate.toJSON(),
          })
        );
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.removePeer(peerId);
      } else if (pc.connectionState === 'disconnected') {
        conn.disconnectedAt = Date.now();
      } else if (pc.connectionState === 'connected') {
        conn.disconnectedAt = null;
      }
      this.emitStats();
    };

    pc.ondatachannel = (ev) => {
      this.attachDataChannel(conn, ev.channel);
    };

    if (initiator) {
      const dc = pc.createDataChannel('p2p-media', { ordered: true });
      this.attachDataChannel(conn, dc);
      void pc
        .createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .then(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN && pc.localDescription) {
            this.ws.send(
              JSON.stringify({
                type: 'signal',
                targetPeerId: peerId,
                signalType: 'offer',
                payload: pc.localDescription.toJSON(),
              })
            );
          }
        })
        .catch(() => {
          this.removePeer(peerId);
        });
    }

    return conn;
  }

  private async handleWebRTCSignal(
    fromPeerId: string,
    fromNickname: string,
    signalType: string,
    payload: unknown
  ): Promise<void> {
    if (!fromPeerId || fromPeerId === this.peerId) return;

    if (signalType === 'offer') {
      if (this.peers.size >= MAX_WEBRTC_PEERS && !this.peers.has(fromPeerId)) {
        return;
      }
      const conn = this.ensurePeerConnection(fromPeerId, fromNickname, false);
      try {
        // Polite peer glare handling: peer with larger peerId yields to incoming offer
        if (conn.pc.signalingState !== 'stable') {
          if (this.peerId < fromPeerId) {
            return; // impolite peer ignores colliding offer
          }
          await conn.pc.setLocalDescription({ type: 'rollback' });
        }
        await conn.pc.setRemoteDescription(new RTCSessionDescription(payload as RTCSessionDescriptionInit));
        await this.flushPendingIce(conn);
        const answer = await conn.pc.createAnswer();
        await conn.pc.setLocalDescription(answer);
        if (this.ws && this.ws.readyState === WebSocket.OPEN && conn.pc.localDescription) {
          this.ws.send(
            JSON.stringify({
              type: 'signal',
              targetPeerId: fromPeerId,
              signalType: 'answer',
              payload: conn.pc.localDescription.toJSON(),
            })
          );
        }
      } catch {
        this.removePeer(fromPeerId);
      }
      return;
    }

    const conn = this.peers.get(fromPeerId);
    if (!conn) return;

    if (signalType === 'answer') {
      try {
        if (conn.pc.signalingState === 'have-local-offer') {
          await conn.pc.setRemoteDescription(new RTCSessionDescription(payload as RTCSessionDescriptionInit));
          await this.flushPendingIce(conn);
        }
      } catch {
        // ignore stale answer
      }
    } else if (signalType === 'ice') {
      const candidateInit = payload as RTCIceCandidateInit;
      if (!conn.pc.remoteDescription) {
        conn.pendingIce.push(candidateInit);
        return;
      }
      try {
        await conn.pc.addIceCandidate(new RTCIceCandidate(candidateInit));
      } catch {
        // ignore ice candidate errors
      }
    }
  }

  private async flushPendingIce(conn: PeerConn): Promise<void> {
    while (conn.pendingIce.length > 0) {
      const cand = conn.pendingIce.shift()!;
      try {
        await conn.pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch {
        // ignore
      }
    }
  }

  private attachDataChannel(conn: PeerConn, dc: RTCDataChannel): void {
    conn.dc = dc;
    dc.binaryType = 'arraybuffer';
    try {
      dc.bufferedAmountLowThreshold = LOW_DC_BUFFERED;
    } catch {
      // ignore if unsupported
    }

    dc.onopen = () => {
      // Compact inventory sync: share up to 40 cached complete segments in 1 JSON frame
      const recent = this.cache.listRecentMeta(40);
      if (recent.length > 0) {
        this.sendControl(conn, { type: 'have_batch', segments: recent });
      }
      // Wake any active swarm sessions waiting for peers
      for (const segId of this.segmentListeners.keys()) {
        this.emitSegmentEvent(segId, { type: 'peer_open', peerId: conn.peerId });
      }
      this.emitStats();
    };

    dc.onclose = () => {
      this.failPeerRequests(conn.peerId);
      this.emitStats();
    };

    dc.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        try {
          const ctrl = JSON.parse(ev.data) as PeerControlMessage;
          this.handleDataChannelControl(conn, ctrl);
        } catch {
          // ignore
        }
      } else if (ev.data instanceof ArrayBuffer) {
        this.handleDataChannelChunk(conn, ev.data);
      }
    };
  }

  private sendControl(conn: PeerConn, msg: PeerControlMessage): boolean {
    if (!conn.dc || conn.dc.readyState !== 'open') return false;
    try {
      conn.dc.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  private handleDataChannelControl(conn: PeerConn, msg: PeerControlMessage): void {
    switch (msg.type) {
      case 'have_batch': {
        if (!Array.isArray(msg.segments)) return;
        for (const seg of msg.segments) {
          if (!seg.segmentId || seg.totalBytes <= 0 || seg.totalPieces <= 0) continue;
          this.segmentMeta.set(seg.segmentId, {
            totalBytes: seg.totalBytes,
            totalPieces: seg.totalPieces,
          });
          const set = this.segmentFullHolders.get(seg.segmentId) || new Set<string>();
          set.add(conn.peerId);
          this.segmentFullHolders.set(seg.segmentId, set);
          this.emitSegmentEvent(seg.segmentId, { type: 'have', peerId: conn.peerId });
        }
        break;
      }

      case 'have_full': {
        if (!msg.segmentId || msg.totalBytes <= 0 || msg.totalPieces <= 0) return;
        this.segmentMeta.set(msg.segmentId, {
          totalBytes: msg.totalBytes,
          totalPieces: msg.totalPieces,
        });
        const set = this.segmentFullHolders.get(msg.segmentId) || new Set<string>();
        set.add(conn.peerId);
        this.segmentFullHolders.set(msg.segmentId, set);
        this.emitSegmentEvent(msg.segmentId, { type: 'have', peerId: conn.peerId });
        break;
      }

      case 'have_pieces': {
        if (!msg.segmentId || !Array.isArray(msg.pieces) || msg.totalBytes <= 0 || msg.totalPieces <= 0) {
          return;
        }
        this.segmentMeta.set(msg.segmentId, {
          totalBytes: msg.totalBytes,
          totalPieces: msg.totalPieces,
        });
        let pieceMap = this.segmentPieceHolders.get(msg.segmentId);
        if (!pieceMap) {
          pieceMap = new Map<number, Set<string>>();
          this.segmentPieceHolders.set(msg.segmentId, pieceMap);
        }
        for (const idx of msg.pieces) {
          if (typeof idx !== 'number' || idx < 0 || idx >= msg.totalPieces) continue;
          let holders = pieceMap.get(idx);
          if (!holders) {
            holders = new Set<string>();
            pieceMap.set(idx, holders);
          }
          holders.add(conn.peerId);
        }
        this.emitSegmentEvent(msg.segmentId, { type: 'have', peerId: conn.peerId });
        break;
      }

      case 'req_piece': {
        const piece = this.cache.getPiece(msg.segmentId, msg.pieceIndex);
        if (!piece || !conn.dc || conn.dc.readyState !== 'open') {
          this.sendControl(conn, {
            type: 'nack',
            reqId: msg.reqId,
            segmentId: msg.segmentId,
            pieceIndex: msg.pieceIndex,
            reason: 'missing',
          });
          return;
        }

        // Fair upload concurrency guard & congestion rejection (<20ms failover to another peer!)
        let perPeerUploads = 0;
        for (const up of this.activeUploads.values()) {
          if (up.peerId === conn.peerId) perPeerUploads += 1;
        }
        if (
          this.activeUploads.size >= MAX_CONCURRENT_UPLOADS ||
          perPeerUploads >= MAX_UPLOADS_PER_PEER ||
          conn.dc.bufferedAmount > MAX_DC_BUFFERED
        ) {
          this.sendControl(conn, {
            type: 'nack',
            reqId: msg.reqId,
            segmentId: msg.segmentId,
            pieceIndex: msg.pieceIndex,
            reason: 'busy',
          });
          return;
        }

        void this.streamPieceToPeer(conn, msg.reqId, piece);
        break;
      }

      case 'cancel': {
        const key = `${conn.peerId}:${msg.reqId}`;
        const up = this.activeUploads.get(key);
        if (up) {
          up.cancelled = true;
        }
        break;
      }

      case 'nack': {
        const pending = this.pendingPieceReqs.get(msg.reqId);
        if (pending && pending.peerId === conn.peerId) {
          clearTimeout(pending.timer);
          this.pendingPieceReqs.delete(msg.reqId);
          conn.inflightReqs = Math.max(0, conn.inflightReqs - 1);
          pending.resolve({ ok: false, reason: msg.reason === 'busy' ? 'busy' : 'missing' });
        }
        break;
      }
    }
  }

  private waitForBufferLow(dc: RTCDataChannel, upload: ActiveUpload): Promise<boolean> {
    if (dc.readyState !== 'open' || upload.cancelled) return Promise.resolve(false);
    if (dc.bufferedAmount <= LOW_DC_BUFFERED) return Promise.resolve(true);

    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        dc.removeEventListener('bufferedamountlow', onLow);
        dc.removeEventListener('close', onClose);
        clearTimeout(safety);
        resolve(ok);
      };
      const onLow = () => finish(!upload.cancelled && dc.readyState === 'open');
      const onClose = () => finish(false);
      const safety = window.setTimeout(() => {
        finish(!upload.cancelled && dc.readyState === 'open' && dc.bufferedAmount <= MAX_DC_BUFFERED * 2);
      }, 1500);
      dc.addEventListener('bufferedamountlow', onLow, { once: true });
      dc.addEventListener('close', onClose, { once: true });
    });
  }

  private async streamPieceToPeer(conn: PeerConn, reqId: number, piece: Uint8Array): Promise<void> {
    const dc = conn.dc;
    if (!dc || dc.readyState !== 'open') return;

    const uploadKey = `${conn.peerId}:${reqId}`;
    const upload: ActiveUpload = { peerId: conn.peerId, reqId, cancelled: false };
    this.activeUploads.set(uploadKey, upload);

    try {
      const totalBytes = piece.byteLength;
      for (let offset = 0; offset < totalBytes; offset += CHUNK_SIZE) {
        if (upload.cancelled || dc.readyState !== 'open') return;
        if (dc.bufferedAmount > MAX_DC_BUFFERED) {
          const ok = await this.waitForBufferLow(dc, upload);
          if (!ok || upload.cancelled || dc.readyState !== 'open') return;
        }
        const slice = piece.subarray(offset, Math.min(offset + CHUNK_SIZE, totalBytes));
        dc.send(encodePieceFrame(reqId, offset, totalBytes, slice));
      }
      if (!upload.cancelled) {
        this.p2pUploadedBytes += totalBytes;
        conn.chunksShared += 1;
        this.emitStats();
      }
    } catch {
      // peer closed mid-transfer
    } finally {
      this.activeUploads.delete(uploadKey);
    }
  }

  private handleDataChannelChunk(conn: PeerConn, buf: ArrayBuffer): void {
    const decoded = decodePieceFrame(buf);
    if (!decoded) return;
    const { reqId, offsetInPiece, pieceTotalBytes, payload } = decoded;
    const pending = this.pendingPieceReqs.get(reqId);
    if (!pending || pending.peerId !== conn.peerId) return;
    if (pieceTotalBytes <= 0 || pieceTotalBytes > PIECE_SIZE || offsetInPiece + payload.byteLength > pieceTotalBytes) {
      return;
    }

    if (!pending.buffer) {
      pending.totalBytes = pieceTotalBytes;
      pending.buffer = new Uint8Array(pieceTotalBytes);
    }
    if (pending.receivedOffsets.has(offsetInPiece)) return;

    pending.receivedOffsets.add(offsetInPiece);
    pending.buffer.set(payload, offsetInPiece);
    pending.receivedBytes += payload.byteLength;

    if (pending.receivedBytes >= pending.totalBytes) {
      clearTimeout(pending.timer);
      this.pendingPieceReqs.delete(reqId);
      conn.inflightReqs = Math.max(0, conn.inflightReqs - 1);
      conn.recentTimeouts = Math.max(0, conn.recentTimeouts - 1);

      const elapsedSec = Math.max(0.01, (performance.now() - pending.startedAt) / 1000);
      const instantBps = pending.totalBytes / elapsedSec;
      conn.ewmaBps = Math.max(32 * 1024, Math.min(20 * 1024 * 1024, conn.ewmaBps * 0.65 + instantBps * 0.35));

      pending.resolve({ ok: true, data: pending.buffer });
    }
  }

  private failPeerRequests(peerId: string): void {
    for (const [reqId, pending] of this.pendingPieceReqs.entries()) {
      if (pending.peerId === peerId) {
        clearTimeout(pending.timer);
        this.pendingPieceReqs.delete(reqId);
        pending.resolve({ ok: false, reason: 'closed' });
      }
    }
    for (const up of this.activeUploads.values()) {
      if (up.peerId === peerId) {
        up.cancelled = true;
      }
    }
  }

  private removePeer(peerId: string): void {
    this.failPeerRequests(peerId);
    const conn = this.peers.get(peerId);
    if (conn) {
      try {
        conn.dc?.close();
        conn.pc.close();
      } catch {
        // ignore
      }
      this.peers.delete(peerId);
    }
    for (const set of this.segmentFullHolders.values()) {
      set.delete(peerId);
    }
    for (const pieceMap of this.segmentPieceHolders.values()) {
      for (const set of pieceMap.values()) {
        set.delete(peerId);
      }
    }
  }

  private reportStatsToRoom(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const openCount = this.getOpenPeerIds().length;
    this.ws.send(
      JSON.stringify({
        type: 'stats',
        p2pBytes: this.p2pDownloadedBytes,
        httpBytes: this.httpDownloadedBytes,
        uploadedBytes: this.p2pUploadedBytes,
        connectedPeers: openCount,
      })
    );
  }

  getStats(): LocalP2PStats {
    return {
      peerId: this.peerId,
      signalingConnected: this.signalingConnected,
      signalingEndpoint: this.signalingEndpoint,
      viewerCount: this.viewerCount,
      connectedPeers: Array.from(this.peers.values()).map((p) => ({
        peerId: p.peerId,
        nickname: p.nickname,
        state: p.dc?.readyState || p.pc.connectionState,
        chunksShared: p.chunksShared,
      })),
      p2pDownloadedBytes: this.p2pDownloadedBytes,
      httpDownloadedBytes: this.httpDownloadedBytes,
      p2pUploadedBytes: this.p2pUploadedBytes,
      p2pSegments: this.p2pSegments,
      httpSegments: this.httpSegments,
      cachedSegments: this.cache.size,
      activeEdgeNode: this.activeEdgeNode,
      roomStats: this.roomStats,
    };
  }

  private emitStats(): void {
    this.callbacks.onStats?.(this.getStats());
  }
}
