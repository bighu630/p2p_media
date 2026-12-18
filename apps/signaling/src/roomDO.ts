import { DurableObject } from 'cloudflare:workers';
import type { ChatMessage, ClientToRoomMessage, Env, PeerAttachment } from './types';

const MAX_MESH_SUGGESTIONS = 6;
const MAX_CHAT_HISTORY = 50;
const MAX_STORED_DANMAKU = 5000;
const MAX_TRACKED_SEGMENTS = 256;

interface PeerStats {
  p2pBytes: number;
  httpBytes: number;
  uploadedBytes: number;
  connectedPeers: number;
  updatedAt: number;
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
  private segmentOrder: string[] = [];
  private peerStats = new Map<string, PeerStats>();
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

    // Keep table size bounded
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

      const allPeers = this.getActivePeers();
      const otherPeers = allPeers.filter((p) => p.peerId !== peerId);

      // Suggest up to MAX_MESH_SUGGESTIONS random neighbors to keep WebRTC topology sparse & scalable
      const suggested = pickRandom(otherPeers, MAX_MESH_SUGGESTIONS).map((p) => ({
        peerId: p.peerId,
        nickname: p.nickname,
      }));

      const swarmHave: Record<string, string[]> = {};
      for (const [segId, holders] of this.segmentHolders.entries()) {
        const activeHolders = Array.from(holders).filter((id) => id !== peerId);
        if (activeHolders.length > 0) {
          swarmHave[segId] = activeHolders.slice(0, 8);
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

      case 'have': {
        if (!msg.segmentId || msg.segmentId.length > 128) return;
        let holders = this.segmentHolders.get(msg.segmentId);
        if (!holders) {
          holders = new Set<string>();
          this.segmentHolders.set(msg.segmentId, holders);
          this.segmentOrder.push(msg.segmentId);
          while (this.segmentOrder.length > MAX_TRACKED_SEGMENTS) {
            const oldest = this.segmentOrder.shift();
            if (oldest) this.segmentHolders.delete(oldest);
          }
        }
        holders.add(attachment.peerId);
        this.broadcast(
          {
            type: 'peer_have',
            peerId: attachment.peerId,
            segmentId: msg.segmentId,
          },
          attachment.peerId
        );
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
        const viewerCount = this.ctx.getWebSockets().length;
        this.broadcast({
          type: 'room_stats',
          roomStats: this.aggregateRoomStats(viewerCount),
        });
        break;
      }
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

    this.peerStats.delete(attachment.peerId);
    for (const holders of this.segmentHolders.values()) {
      holders.delete(attachment.peerId);
    }

    const remaining = this.ctx.getWebSockets().filter((s) => s !== ws).length;
    this.broadcast(
      {
        type: 'peer_left',
        peerId: attachment.peerId,
        viewerCount: remaining,
      },
      attachment.peerId
    );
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
  if (items.length <= max) return items;
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, max);
}
