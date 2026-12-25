import { DurableObject } from 'cloudflare:workers';
import type { ChatMessage, ClientToRoomMessage, Env, PeerAttachment, PlaybackMode } from './types';

const MAX_MESH_SUGGESTIONS = 8;
const MAX_CHAT_HISTORY = 50;
const MAX_STORED_DANMAKU = 5000;
const MAX_TRACKED_SEGMENTS = 384;
const HTTP_LEASE_TTL_MS = 12_000;
const LIVE_PLAYLIST_TTL_MS = 1_400;
const DVR_PLAYLIST_TTL_MS = 8_000;
const PLAYLIST_LEASE_TTL_MS = 3_000;
const STATS_BROADCAST_INTERVAL_MS = 3_000;

interface PeerStats {
  p2pBytes: number;
  httpBytes: number;
  uploadedBytes: number;
  connectedPeers: number;
  updatedAt: number;
}

interface PeerRuntimeState {
  mode: PlaybackMode;
  seq: number;
  openPeers: Set<string>;
  updatedAt: number;
}

interface PeerFetchScore {
  lastFetchAt: number;
  activeLeases: number;
  totalFetches: number;
}

interface SegmentLease {
  peerId: string;
  startedAt: number;
  expiresAt: number;
}

interface PlaylistCacheEntry {
  text: string;
  edgeUrl?: string;
  fetchedAt: number;
}

interface PlaylistWaiter {
  ws: WebSocket;
  peerId: string;
  reqId: number;
  expiresAt: number;
}

interface DanmakuRow {
  [key: string]: SqlStorageValue;
  id: string;
  epoch: number;
  media_time_sec: number | null;
  peer_id: string;
  nickname: string;
  text: string;
  danmaku: number;
  timestamp: number;
}

export class RoomDO extends DurableObject<Env> {
  // In-memory swarm index per room (rebuilt quickly as active peers announce)
  private segmentHolders = new Map<string, Set<string>>();
  private segmentMeta = new Map<string, { totalBytes: number; totalPieces: number }>();
  private segmentOrder: string[] = [];
  private segmentLeases = new Map<string, SegmentLease>();
  private segmentWaiters = new Map<string, Set<string>>();
  private peerFetchScores = new Map<string, PeerFetchScore>();
  private peerStates = new Map<string, PeerRuntimeState>();
  private peerStats = new Map<string, PeerStats>();

  // Room-shared playlist cache to cut tiny-server m3u8 load by 95%+
  private playlistCache = new Map<'live' | 'dvr', PlaylistCacheEntry>();
  private playlistLeases = new Map<'live' | 'dvr', SegmentLease>();
  private playlistWaiters = new Map<'live' | 'dvr', PlaylistWaiter[]>();

  private currentEpoch = 0;
  private lastStatsBroadcastAt = 0;
  private schemaReady = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ensureSchema();
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS danmaku_messages (
        id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL DEFAULT 0,
        media_time_sec REAL,
        peer_id TEXT NOT NULL,
        nickname TEXT NOT NULL,
        text TEXT NOT NULL,
        danmaku INTEGER NOT NULL DEFAULT 1,
        timestamp INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_danmaku_epoch_media
        ON danmaku_messages (epoch, media_time_sec);
      CREATE INDEX IF NOT EXISTS idx_danmaku_ts
        ON danmaku_messages (timestamp);
    `);
    this.schemaReady = true;
  }

  private maybeAdvanceEpoch(epoch?: number): void {
    if (typeof epoch !== 'number' || !Number.isFinite(epoch) || epoch <= 0) return;
    const next = Math.floor(epoch);
    if (this.currentEpoch > 0 && next > this.currentEpoch) {
      // Broadcast switched source/epoch — clear old segment leases, holders & cached playlists
      this.segmentHolders.clear();
      this.segmentMeta.clear();
      this.segmentOrder = [];
      this.segmentLeases.clear();
      this.segmentWaiters.clear();
      this.playlistCache.clear();
      this.playlistLeases.clear();
      this.playlistWaiters.clear();
      for (const score of this.peerFetchScores.values()) {
        score.activeLeases = 0;
      }
    }
    if (next > this.currentEpoch) {
      this.currentEpoch = next;
    }
  }

  private rowToChatMessage(row: DanmakuRow): ChatMessage {
    const msg: ChatMessage = {
      id: row.id,
      peerId: row.peer_id,
      nickname: row.nickname,
      text: row.text,
      danmaku: row.danmaku !== 0,
      timestamp: row.timestamp,
    };
    if (row.epoch > 0) {
      msg.epoch = row.epoch;
    }
    if (row.media_time_sec !== null && Number.isFinite(row.media_time_sec)) {
      msg.mediaTimeSec = row.media_time_sec;
    }
    return msg;
  }

  private getRecentChat(limit = MAX_CHAT_HISTORY): ChatMessage[] {
    this.ensureSchema();
    const rows = this.ctx.storage.sql
      .exec<DanmakuRow>(
        `SELECT id, epoch, media_time_sec, peer_id, nickname, text, danmaku, timestamp
         FROM danmaku_messages
         ORDER BY timestamp DESC
         LIMIT ?`,
        limit
      )
      .toArray();
    rows.reverse();
    return rows.map((r) => this.rowToChatMessage(r));
  }

  private getTimelineDanmaku(epoch?: number, fromSec?: number, toSec?: number): ChatMessage[] {
    this.ensureSchema();
    const hasEpoch = typeof epoch === 'number' && Number.isFinite(epoch) && epoch > 0;
    const from = typeof fromSec === 'number' && Number.isFinite(fromSec) ? fromSec : 0;
    const hasTo = typeof toSec === 'number' && Number.isFinite(toSec) && toSec >= from;

    let rows: DanmakuRow[];
    if (hasEpoch && hasTo) {
      rows = this.ctx.storage.sql
        .exec<DanmakuRow>(
          `SELECT id, epoch, media_time_sec, peer_id, nickname, text, danmaku, timestamp
           FROM danmaku_messages
           WHERE danmaku = 1 AND media_time_sec IS NOT NULL AND epoch = ?
             AND media_time_sec >= ? AND media_time_sec <= ?
           ORDER BY media_time_sec ASC, timestamp ASC
           LIMIT 2000`,
          epoch,
          from,
          toSec
        )
        .toArray();
    } else if (hasEpoch) {
      rows = this.ctx.storage.sql
        .exec<DanmakuRow>(
          `SELECT id, epoch, media_time_sec, peer_id, nickname, text, danmaku, timestamp
           FROM danmaku_messages
           WHERE danmaku = 1 AND media_time_sec IS NOT NULL AND epoch = ?
             AND media_time_sec >= ?
           ORDER BY media_time_sec ASC, timestamp ASC
           LIMIT 2000`,
          epoch,
          from
        )
        .toArray();
    } else {
      rows = this.ctx.storage.sql
        .exec<DanmakuRow>(
          `SELECT id, epoch, media_time_sec, peer_id, nickname, text, danmaku, timestamp
           FROM danmaku_messages
           WHERE danmaku = 1 AND media_time_sec IS NOT NULL AND media_time_sec >= ?
           ORDER BY media_time_sec ASC, timestamp ASC
           LIMIT 2000`,
          from
        )
        .toArray();
    }
    return rows.map((r) => this.rowToChatMessage(r));
  }

  private saveMessage(msg: ChatMessage): void {
    this.ensureSchema();
    const epoch = typeof msg.epoch === 'number' && Number.isFinite(msg.epoch) ? Math.floor(msg.epoch) : 0;
    const mediaTime =
      typeof msg.mediaTimeSec === 'number' && Number.isFinite(msg.mediaTimeSec) && msg.mediaTimeSec >= 0
        ? Math.round(msg.mediaTimeSec * 10) / 10
        : null;

    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO danmaku_messages
       (id, epoch, media_time_sec, peer_id, nickname, text, danmaku, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      msg.id,
      epoch,
      mediaTime,
      msg.peerId,
      msg.nickname,
      msg.text,
      msg.danmaku ? 1 : 0,
      msg.timestamp
    );

    const countRow = this.ctx.storage.sql
      .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM danmaku_messages`)
      .one();
    if (countRow && countRow.cnt > MAX_STORED_DANMAKU) {
      const excess = countRow.cnt - MAX_STORED_DANMAKU;
      this.ctx.storage.sql.exec(
        `DELETE FROM danmaku_messages
         WHERE id IN (
           SELECT id FROM danmaku_messages ORDER BY timestamp ASC LIMIT ?
         )`,
        excess
      );
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.headers.get('Upgrade') === 'websocket') {
      const peerId = (url.searchParams.get('peerId') || crypto.randomUUID().slice(0, 12)).slice(0, 32);
      const nickname = (url.searchParams.get('nickname') || `影迷-${peerId.slice(0, 4)}`).slice(0, 24);

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      const attachment: PeerAttachment = {
        peerId,
        nickname,
        joinedAt: Date.now(),
      };

      this.ctx.acceptWebSocket(server, [peerId]);
      server.serializeAttachment(attachment);

      this.peerStates.set(peerId, {
        mode: 'live',
        seq: 0,
        openPeers: new Set<string>(),
        updatedAt: Date.now(),
      });

      const allPeers = this.getActivePeers();
      const suggested = this.selectSmartPeers(peerId, 'live', 0, new Set<string>(), MAX_MESH_SUGGESTIONS);

      // Send a compact snapshot of recent segment holders for quick warm start
      const swarmHave: Record<string, string[]> = {};
      const recentSegs = this.segmentOrder.slice(-30);
      for (const segId of recentSegs) {
        const holders = this.segmentHolders.get(segId);
        if (!holders) continue;
        const activeHolders = pickRandom(
          Array.from(holders).filter((id) => id !== peerId),
          6
        );
        if (activeHolders.length > 0) {
          swarmHave[segId] = activeHolders;
        }
      }

      this.safeSend(server, {
        type: 'welcome',
        peerId,
        nickname,
        viewerCount: allPeers.length,
        suggestedPeers: suggested,
        recentChat: this.getRecentChat(),
        swarmHave,
        roomStats: this.aggregateRoomStats(allPeers.length),
      });

      this.broadcast(
        {
          type: 'peer_joined',
          peerId,
          nickname,
          viewerCount: allPeers.length,
        },
        peerId
      );

      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname.endsWith('/stats')) {
      const peers = this.getActivePeers();
      return Response.json(this.aggregateRoomStats(peers.length));
    }

    if (url.pathname.endsWith('/danmaku')) {
      const epochParam = Number(url.searchParams.get('epoch') || '0');
      const fromParam = url.searchParams.has('from') ? Number(url.searchParams.get('from')) : undefined;
      const toParam = url.searchParams.has('to') ? Number(url.searchParams.get('to')) : undefined;
      const messages = this.getTimelineDanmaku(
        Number.isFinite(epochParam) && epochParam > 0 ? epochParam : undefined,
        fromParam,
        toParam
      );
      return Response.json({
        epoch: epochParam > 0 ? epochParam : 0,
        count: messages.length,
        messages,
      });
    }

    return new Response('Expected WebSocket upgrade', { status: 426 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;

    const attachment = ws.deserializeAttachment() as PeerAttachment | null;
    if (!attachment) return;

    let msg: ClientToRoomMessage;
    try {
      msg = JSON.parse(message) as ClientToRoomMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case 'ping':
        this.safeSend(ws, { type: 'pong', ts: Date.now() });
        break;

      case 'signal': {
        if (!msg.targetPeerId || msg.targetPeerId === attachment.peerId) return;
        const targets = this.ctx.getWebSockets(msg.targetPeerId);
        for (const targetWs of targets) {
          this.safeSend(targetWs, {
            type: 'signal',
            fromPeerId: attachment.peerId,
            fromNickname: attachment.nickname,
            signalType: msg.signalType,
            payload: msg.payload,
          });
        }
        break;
      }

      case 'peer_state': {
        const mode: PlaybackMode = msg.mode === 'from-start' ? 'from-start' : 'live';
        const seq = typeof msg.seq === 'number' && Number.isFinite(msg.seq) ? msg.seq : 0;
        const openPeers = new Set<string>(
          Array.isArray(msg.openPeers) ? msg.openPeers.filter((id): id is string => typeof id === 'string') : []
        );
        this.peerStates.set(attachment.peerId, {
          mode,
          seq,
          openPeers,
          updatedAt: Date.now(),
        });
        break;
      }

      case 'need_peers': {
        const st = this.peerStates.get(attachment.peerId);
        const mode: PlaybackMode = msg.mode === 'from-start' ? 'from-start' : st?.mode ?? 'live';
        const seq = typeof msg.seq === 'number' && Number.isFinite(msg.seq) ? msg.seq : st?.seq ?? 0;
        const exclude = new Set<string>(
          Array.isArray(msg.exclude) ? msg.exclude.filter((id): id is string => typeof id === 'string') : []
        );
        const suggested = this.selectSmartPeers(attachment.peerId, mode, seq, exclude, MAX_MESH_SUGGESTIONS);
        this.safeSend(ws, {
          type: 'peer_suggestions',
          peers: suggested,
        });
        break;
      }

      case 'claim_segment': {
        this.handleClaimSegment(ws, attachment, msg);
        break;
      }

      case 'release_claim': {
        this.handleReleaseClaim(attachment.peerId, msg.segmentId);
        break;
      }

      case 'have': {
        if (!msg.segmentId || msg.segmentId.length > 128) return;
        this.handlePeerHave(attachment.peerId, msg.segmentId, Boolean(msg.partial), msg.totalBytes, msg.totalPieces);
        break;
      }

      case 'playlist_req': {
        this.handlePlaylistReq(ws, attachment, msg);
        break;
      }

      case 'playlist_pub': {
        this.handlePlaylistPub(attachment.peerId, msg);
        break;
      }

      case 'chat': {
        const clean = (msg.text || '').trim().slice(0, 240);
        if (!clean) return;
        const chatMsg: ChatMessage = {
          id: crypto.randomUUID().slice(0, 10),
          peerId: attachment.peerId,
          nickname: attachment.nickname,
          text: clean,
          danmaku: msg.danmaku !== false,
          timestamp: Date.now(),
        };
        if (typeof msg.epoch === 'number' && Number.isFinite(msg.epoch) && msg.epoch > 0) {
          chatMsg.epoch = Math.floor(msg.epoch);
        }
        if (
          typeof msg.mediaTimeSec === 'number' &&
          Number.isFinite(msg.mediaTimeSec) &&
          msg.mediaTimeSec >= 0
        ) {
          chatMsg.mediaTimeSec = Math.round(msg.mediaTimeSec * 10) / 10;
        }
        this.saveMessage(chatMsg);
        this.broadcast({ type: 'chat', message: chatMsg });
        break;
      }

      case 'get_timeline_danmaku': {
        const messages = this.getTimelineDanmaku(msg.epoch, msg.fromSec, msg.toSec);
        this.safeSend(ws, {
          type: 'timeline_danmaku',
          epoch: msg.epoch || 0,
          messages,
        });
        break;
      }

      case 'stats': {
        this.peerStats.set(attachment.peerId, {
          p2pBytes: Math.max(0, Number(msg.p2pBytes) || 0),
          httpBytes: Math.max(0, Number(msg.httpBytes) || 0),
          uploadedBytes: Math.max(0, Number(msg.uploadedBytes) || 0),
          connectedPeers: Math.max(0, Number(msg.connectedPeers) || 0),
          updatedAt: Date.now(),
        });
        const now = Date.now();
        if (now - this.lastStatsBroadcastAt >= STATS_BROADCAST_INTERVAL_MS) {
          this.lastStatsBroadcastAt = now;
          const viewerCount = this.ctx.getWebSockets().length;
          this.broadcast({
            type: 'room_stats',
            roomStats: this.aggregateRoomStats(viewerCount),
          });
        }
        break;
      }
    }
  }

  private handleClaimSegment(
    ws: WebSocket,
    attachment: PeerAttachment,
    msg: Extract<ClientToRoomMessage, { type: 'claim_segment' }>
  ): void {
    const segId = msg.segmentId;
    if (!segId || segId.length > 128) return;
    this.maybeAdvanceEpoch(msg.epoch);

    const now = Date.now();
    const peerId = attachment.peerId;
    const openPeers = Array.isArray(msg.openPeers)
      ? msg.openPeers.filter((id): id is string => typeof id === 'string' && id !== peerId)
      : [];
    const openSet = new Set(openPeers);

    // Keep runtime openPeers fresh
    const existingState = this.peerStates.get(peerId);
    if (existingState) {
      existingState.openPeers = openSet;
      existingState.updatedAt = now;
    }

    // Prune expired lease for this segment
    const existingLease = this.segmentLeases.get(segId);
    if (existingLease && (existingLease.expiresAt <= now || !this.isPeerOnline(existingLease.peerId))) {
      this.clearLease(segId);
    }

    // 1. Direct connected peers already holding this segment -> pull via P2P immediately!
    const holders = this.segmentHolders.get(segId);
    const activeHolders = holders
      ? Array.from(holders).filter((id) => id !== peerId && this.isPeerOnline(id))
      : [];
    const directHolders = activeHolders.filter((id) => openSet.has(id));
    if (directHolders.length > 0) {
      this.safeSend(ws, {
        type: 'claim_res',
        claimId: msg.claimId,
        segmentId: segId,
        action: 'p2p',
        holders: pickRandom(directHolders, directHolders.length),
        meta: this.segmentMeta.get(segId),
      });
      return;
    }

    // 2. Isolated peer (no open WebRTC peers at all): cannot receive or seed P2P yet.
    // Allow direct HTTP WITHOUT occupying the swarm's exclusive HTTP lease so connected
    // peers never end up waiting on an isolated peer that cannot seed to anyone!
    if (openPeers.length === 0) {
      this.safeSend(ws, {
        type: 'claim_res',
        claimId: msg.claimId,
        segmentId: segId,
        action: 'fetch_http',
        leaseMs: HTTP_LEASE_TTL_MS,
      });
      return;
    }

    // 3. Other peers hold it (2-hop reachable via mesh) and not urgent -> wait for P2P propagation
    if (activeHolders.length > 0 && !msg.urgent) {
      this.addWaiter(segId, peerId);
      const suggestPeers = this.resolvePeerInfos(
        pickRandom(
          activeHolders.filter((id) => !openSet.has(id)),
          2
        )
      );
      this.safeSend(ws, {
        type: 'claim_res',
        claimId: msg.claimId,
        segmentId: segId,
        action: 'wait_p2p',
        holders: pickRandom(activeHolders, 4),
        meta: this.segmentMeta.get(segId),
        fetchers: [],
        suggestPeers,
        retryAfterMs: 1200,
      });
      return;
    }

    // 4. Another peer already holds the single HTTP fetch lease for this segment!
    const activeLease = this.segmentLeases.get(segId);
    if (activeLease && activeLease.peerId !== peerId && !msg.urgent) {
      this.addWaiter(segId, peerId);
      const suggestPeers = !openSet.has(activeLease.peerId)
        ? this.resolvePeerInfos([activeLease.peerId])
        : [];
      this.safeSend(ws, {
        type: 'claim_res',
        claimId: msg.claimId,
        segmentId: segId,
        action: 'wait_p2p',
        holders: [],
        meta: this.segmentMeta.get(segId),
        fetchers: [activeLease.peerId],
        suggestPeers,
        retryAfterMs: 1500,
      });
      return;
    }

    // 5. Fair HTTP Seeder Rotation:
    // If this peer recently fetched another segment from HTTP and other connected swarm peers
    // exist in the same mode, defer briefly (250-450ms) so another peer claims this segment
    // instead. This rotates the 1x server download evenly across all viewers (1/N each!).
    if (!msg.urgent && !msg.retried && (!activeLease || activeLease.peerId !== peerId)) {
      const score = this.peerFetchScores.get(peerId);
      const myMode = this.peerStates.get(peerId)?.mode ?? 'live';
      let otherSwarmPeers = 0;
      for (const [pid, pst] of this.peerStates.entries()) {
        if (pid !== peerId && pst.mode === myMode && pst.openPeers.size > 0 && this.isPeerOnline(pid)) {
          otherSwarmPeers += 1;
        }
      }
      const cooldownMs = Math.min(otherSwarmPeers, 8) * 1800;
      const recentlyFetched = score && (score.activeLeases >= 1 || now - score.lastFetchAt < cooldownMs);
      if (otherSwarmPeers >= 1 && recentlyFetched) {
        this.addWaiter(segId, peerId);
        this.safeSend(ws, {
          type: 'claim_res',
          claimId: msg.claimId,
          segmentId: segId,
          action: 'defer',
          retryAfterMs: 260 + Math.floor(Math.random() * 220),
        });
        return;
      }
    }

    // 6. Grant exclusive HTTP fetch lease to this peer
    this.grantLease(segId, peerId, now);
    this.safeSend(ws, {
      type: 'claim_res',
      claimId: msg.claimId,
      segmentId: segId,
      action: 'fetch_http',
      leaseMs: HTTP_LEASE_TTL_MS,
    });
  }

  private handleReleaseClaim(peerId: string, segId: string): void {
    if (!segId) return;
    const lease = this.segmentLeases.get(segId);
    if (lease && lease.peerId === peerId) {
      this.clearLease(segId);
      this.notifyWaiters(segId, { type: 'lease_released', segmentId: segId }, peerId, true);
    }
  }

  private handlePeerHave(
    peerId: string,
    segId: string,
    partial: boolean,
    totalBytes?: number,
    totalPieces?: number
  ): void {
    let holders = this.segmentHolders.get(segId);
    if (!holders) {
      holders = new Set<string>();
      this.segmentHolders.set(segId, holders);
      this.segmentOrder.push(segId);
      while (this.segmentOrder.length > MAX_TRACKED_SEGMENTS) {
        const oldest = this.segmentOrder.shift();
        if (oldest) {
          this.segmentHolders.delete(oldest);
          this.segmentMeta.delete(oldest);
          this.segmentLeases.delete(oldest);
          this.segmentWaiters.delete(oldest);
        }
      }
    }
    holders.add(peerId);
    if (typeof totalBytes === 'number' && totalBytes > 0 && typeof totalPieces === 'number' && totalPieces > 0) {
      this.segmentMeta.set(segId, { totalBytes, totalPieces });
    }

    // If complete segment arrived, release HTTP fetch lease
    if (!partial) {
      const lease = this.segmentLeases.get(segId);
      if (lease && lease.peerId === peerId) {
        this.clearLease(segId);
      }
    }

    // Notify ONLY peers currently waiting for this segment (no O(N^2) room-wide flood!)
    this.notifyWaiters(
      segId,
      {
        type: 'segment_ready',
        segmentId: segId,
        peerId,
        partial,
        totalBytes,
        totalPieces,
      },
      peerId,
      !partial
    );
  }

  private handlePlaylistReq(
    ws: WebSocket,
    attachment: PeerAttachment,
    msg: Extract<ClientToRoomMessage, { type: 'playlist_req' }>
  ): void {
    const kind = msg.kind === 'dvr' ? 'dvr' : 'live';
    this.maybeAdvanceEpoch(msg.epoch);
    const now = Date.now();
    const ttl = kind === 'live' ? LIVE_PLAYLIST_TTL_MS : DVR_PLAYLIST_TTL_MS;

    // 1. Fresh cached playlist -> 0 HTTP requests to real server!
    const cached = this.playlistCache.get(kind);
    if (!msg.forceHttp && cached && now - cached.fetchedAt <= ttl) {
      this.safeSend(ws, {
        type: 'playlist_res',
        reqId: msg.reqId,
        kind,
        action: 'cached',
        text: cached.text,
        edgeUrl: cached.edgeUrl,
        ageMs: now - cached.fetchedAt,
      });
      return;
    }

    // Prune expired playlist lease
    const lease = this.playlistLeases.get(kind);
    if (lease && (lease.expiresAt <= now || !this.isPeerOnline(lease.peerId))) {
      this.playlistLeases.delete(kind);
    }

    // 2. Another peer is currently fetching this playlist -> piggyback on their response!
    const activeLease = this.playlistLeases.get(kind);
    if (!msg.forceHttp && activeLease && activeLease.peerId !== attachment.peerId) {
      const list = this.playlistWaiters.get(kind) || [];
      // Drop stale waiters
      const fresh = list.filter((w) => w.expiresAt > now);
      fresh.push({ ws, peerId: attachment.peerId, reqId: msg.reqId, expiresAt: now + 2500 });
      this.playlistWaiters.set(kind, fresh);
      return;
    }

    // 3. Elect this peer as the sole playlist fetcher for this window
    this.playlistLeases.set(kind, {
      peerId: attachment.peerId,
      startedAt: now,
      expiresAt: now + PLAYLIST_LEASE_TTL_MS,
    });
    this.safeSend(ws, {
      type: 'playlist_res',
      reqId: msg.reqId,
      kind,
      action: 'fetch_http',
    });
  }

  private handlePlaylistPub(
    peerId: string,
    msg: Extract<ClientToRoomMessage, { type: 'playlist_pub' }>
  ): void {
    const kind = msg.kind === 'dvr' ? 'dvr' : 'live';
    this.maybeAdvanceEpoch(msg.epoch);
    const now = Date.now();

    const lease = this.playlistLeases.get(kind);
    if (lease && lease.peerId === peerId) {
      this.playlistLeases.delete(kind);
    }

    const waiters = this.playlistWaiters.get(kind) || [];
    this.playlistWaiters.delete(kind);

    if (msg.failed || !msg.text) {
      // Promote first waiting peer to fetch HTTP instead
      const validWaiters = waiters.filter((w) => w.expiresAt > now);
      if (validWaiters.length > 0) {
        const next = validWaiters.shift()!;
        this.playlistLeases.set(kind, {
          peerId: next.peerId,
          startedAt: now,
          expiresAt: now + PLAYLIST_LEASE_TTL_MS,
        });
        this.safeSend(next.ws, {
          type: 'playlist_res',
          reqId: next.reqId,
          kind,
          action: 'fetch_http',
        });
        if (validWaiters.length > 0) {
          this.playlistWaiters.set(kind, validWaiters);
        }
      }
      return;
    }

    // Store fresh playlist & fan out to every queued waiter with zero extra server hits
    this.playlistCache.set(kind, {
      text: msg.text,
      edgeUrl: msg.edgeUrl,
      fetchedAt: now,
    });
    for (const w of waiters) {
      if (w.expiresAt <= now) continue;
      this.safeSend(w.ws, {
        type: 'playlist_res',
        reqId: w.reqId,
        kind,
        action: 'cached',
        text: msg.text,
        edgeUrl: msg.edgeUrl,
        ageMs: 0,
      });
    }
  }

  private grantLease(segId: string, peerId: string, now: number): void {
    const prev = this.segmentLeases.get(segId);
    if (prev && prev.peerId !== peerId) {
      const prevScore = this.peerFetchScores.get(prev.peerId);
      if (prevScore) prevScore.activeLeases = Math.max(0, prevScore.activeLeases - 1);
    }
    this.segmentLeases.set(segId, {
      peerId,
      startedAt: now,
      expiresAt: now + HTTP_LEASE_TTL_MS,
    });
    const score = this.peerFetchScores.get(peerId) || {
      lastFetchAt: 0,
      activeLeases: 0,
      totalFetches: 0,
    };
    if (!prev || prev.peerId !== peerId) {
      score.activeLeases += 1;
      score.totalFetches += 1;
    }
    score.lastFetchAt = now;
    this.peerFetchScores.set(peerId, score);
  }

  private clearLease(segId: string): void {
    const prev = this.segmentLeases.get(segId);
    if (!prev) return;
    this.segmentLeases.delete(segId);
    const score = this.peerFetchScores.get(prev.peerId);
    if (score) {
      score.activeLeases = Math.max(0, score.activeLeases - 1);
    }
  }

  private addWaiter(segId: string, peerId: string): void {
    let set = this.segmentWaiters.get(segId);
    if (!set) {
      set = new Set<string>();
      this.segmentWaiters.set(segId, set);
    }
    set.add(peerId);
  }

  private notifyWaiters(segId: string, payload: unknown, excludePeerId: string, clearAfter: boolean): void {
    const waiters = this.segmentWaiters.get(segId);
    if (!waiters || waiters.size === 0) return;
    const encoded = JSON.stringify(payload);
    for (const pid of waiters) {
      if (pid === excludePeerId) continue;
      for (const targetWs of this.ctx.getWebSockets(pid)) {
        try {
          targetWs.send(encoded);
        } catch {
          // ignore
        }
      }
    }
    if (clearAfter) {
      this.segmentWaiters.delete(segId);
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.handleDisconnect(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.handleDisconnect(ws);
  }

  private handleDisconnect(ws: WebSocket): void {
    const attachment = ws.deserializeAttachment() as PeerAttachment | null;
    if (!attachment) return;
    const peerId = attachment.peerId;

    this.peerStats.delete(peerId);
    this.peerStates.delete(peerId);
    this.peerFetchScores.delete(peerId);

    for (const holders of this.segmentHolders.values()) {
      holders.delete(peerId);
    }
    for (const waiters of this.segmentWaiters.values()) {
      waiters.delete(peerId);
    }

    // Immediately release any HTTP segment leases held by the disconnected peer
    for (const [segId, lease] of this.segmentLeases.entries()) {
      if (lease.peerId === peerId) {
        this.segmentLeases.delete(segId);
        this.notifyWaiters(segId, { type: 'lease_released', segmentId: segId }, peerId, true);
      }
    }

    // Release any playlist fetch lease held by this peer
    for (const kind of ['live', 'dvr'] as const) {
      const lease = this.playlistLeases.get(kind);
      if (lease && lease.peerId === peerId) {
        this.handlePlaylistPub(peerId, { type: 'playlist_pub', kind, failed: true });
      }
    }

    const remaining = this.ctx.getWebSockets().filter((s) => s !== ws).length;
    this.broadcast(
      {
        type: 'peer_left',
        peerId,
        viewerCount: remaining,
      },
      peerId
    );
  }

  private isPeerOnline(peerId: string): boolean {
    return this.ctx.getWebSockets(peerId).length > 0;
  }

  private resolvePeerInfos(peerIds: string[]): { peerId: string; nickname: string }[] {
    const out: { peerId: string; nickname: string }[] = [];
    for (const pid of peerIds) {
      const sockets = this.ctx.getWebSockets(pid);
      if (sockets.length === 0) continue;
      const att = sockets[0].deserializeAttachment() as PeerAttachment | null;
      if (att) {
        out.push({ peerId: att.peerId, nickname: att.nickname });
      }
    }
    return out;
  }

  /**
   * Smart neighbor selection:
   * - Prefer peers in the same playback mode (live vs from-start)
   * - Prefer peers close to the requester's playback sequence (overlapping caches!)
   * - Prefer peers with lower current WebRTC degree so the mesh stays balanced (no super-node hotspots)
   */
  private selectSmartPeers(
    selfId: string,
    mode: PlaybackMode,
    seq: number,
    exclude: Set<string>,
    max: number
  ): { peerId: string; nickname: string }[] {
    const all = this.getActivePeers().filter((p) => p.peerId !== selfId && !exclude.has(p.peerId));
    if (all.length === 0) return [];

    const scored = all.map((p) => {
      const st = this.peerStates.get(p.peerId);
      const sameMode = (st?.mode ?? 'live') === mode ? 0 : 1;
      const seqDist = mode === 'from-start' && st ? Math.abs(st.seq - seq) : 0;
      const degree = st ? st.openPeers.size : 0;
      // Add small random jitter so peers don't all converge on the exact same neighbor
      const score = sameMode * 1000 + Math.min(seqDist, 200) * 2 + degree * 12 + Math.random() * 18;
      return { peer: p, score };
    });

    scored.sort((a, b) => a.score - b.score);
    return scored.slice(0, max).map(({ peer }) => ({
      peerId: peer.peerId,
      nickname: peer.nickname,
    }));
  }

  private getActivePeers(): PeerAttachment[] {
    const out: PeerAttachment[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as PeerAttachment | null;
      if (att) out.push(att);
    }
    return out;
  }

  private aggregateRoomStats(viewerCount: number) {
    let totalP2PBytes = 0;
    let totalHttpBytes = 0;
    let totalUploadedBytes = 0;
    for (const st of this.peerStats.values()) {
      totalP2PBytes += st.p2pBytes;
      totalHttpBytes += st.httpBytes;
      totalUploadedBytes += st.uploadedBytes;
    }
    const total = totalP2PBytes + totalHttpBytes;
    const p2pRatio = total > 0 ? Math.round((totalP2PBytes / total) * 1000) / 10 : 0;
    return {
      viewerCount,
      totalP2PBytes,
      totalHttpBytes,
      totalUploadedBytes,
      p2pRatio,
    };
  }

  private broadcast(payload: unknown, excludePeerId?: string): void {
    const encoded = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      if (excludePeerId) {
        const att = ws.deserializeAttachment() as PeerAttachment | null;
        if (att?.peerId === excludePeerId) continue;
      }
      try {
        ws.send(encoded);
      } catch {
        // Ignore broken sockets; webSocketClose cleans them up
      }
    }
  }

  private safeSend(ws: WebSocket, payload: unknown): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore
    }
  }
}

function pickRandom<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items.slice();
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, max);
}
