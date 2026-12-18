import { getEndpointConfig, toWebSocketUrl } from '../config';
import type { ChatMessage, LocalP2PStats, RoomSwarmStats } from '../types';
import {
  CHUNK_SIZE,
  decodeChunkFrame,
  encodeChunkFrame,
  type PeerControlMessage,
} from './protocol';
import { SegmentCache } from './segmentCache';

const MAX_WEBRTC_PEERS = 6;
const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

interface PeerConn {
  peerId: string;
  nickname: string;
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  chunksShared: number;
}

interface PendingTransfer {
  reqId: number;
  segmentId: string;
  peerId: string;
  totalBytes: number;
  totalChunks: number;
  receivedChunks: number;
  chunks: Uint8Array[];
  timer: number;
  resolve: (data: ArrayBuffer | null) => void;
}

export interface P2PEngineCallbacks {
  onStats?: (stats: LocalP2PStats) => void;
  onChat?: (messages: ChatMessage[], incoming?: ChatMessage) => void;
}

export class P2PEngine {
  readonly peerId: string;
  readonly cache = new SegmentCache(192 * 1024 * 1024);

  private nickname: string;
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private statsTimer: number | null = null;
  private destroyed = false;

  private peers = new Map<string, PeerConn>();
  private peerHave = new Map<string, Set<string>>(); // segmentId -> Set<peerId>
  private pending = new Map<number, PendingTransfer>();
  private inflightFetches = new Map<string, Promise<ArrayBuffer | null>>();
  private foregroundLoads = 0;
  private foregroundIdleListeners = new Set<() => void>();
  private nextReqId = 1;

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
  }

  destroy(): void {
    this.destroyed = true;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    if (this.statsTimer !== null) clearInterval(this.statsTimer);
    for (const transfer of this.pending.values()) {
      clearTimeout(transfer.timer);
      transfer.resolve(null);
    }
    this.pending.clear();

    for (const peer of this.peers.values()) {
      try {
        peer.dc?.close();
        peer.pc.close();
      } catch {
        // ignore
      }
    }
    this.peers.clear();
    this.peerHave.clear();
    this.cache.clear();

    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }

  setActiveEdgeNode(url: string): void {
    this.activeEdgeNode = url;
    this.emitStats();
  }

  setNickname(name: string): void {
    const trimmed = name.trim().slice(0, 24);
    if (trimmed && trimmed !== this.nickname) {
      this.nickname = trimmed;
      // Reconnect signaling with new nickname so room reflects it cleanly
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

  dedupFetch(
    segmentId: string,
    fetcher: () => Promise<ArrayBuffer | null>
  ): Promise<ArrayBuffer | null> {
    const cached = this.cache.get(segmentId);
    if (cached) return Promise.resolve(cached);

    const existing = this.inflightFetches.get(segmentId);
    if (existing) return existing;

    const promise = fetcher().finally(() => {
      this.inflightFetches.delete(segmentId);
    });
    this.inflightFetches.set(segmentId, promise);
    return promise;
  }

  recordHttpDownload(segmentId: string, data: ArrayBuffer): void {
    this.httpDownloadedBytes += data.byteLength;
    this.httpSegments += 1;
    this.announceHave(segmentId, data);
    this.emitStats();
  }

  recordP2PDownload(segmentId: string, data: ArrayBuffer): void {
    this.p2pDownloadedBytes += data.byteLength;
    this.p2pSegments += 1;
    this.announceHave(segmentId, data);
    this.emitStats();
  }

  announceHave(segmentId: string, data: ArrayBuffer): void {
    this.cache.set(segmentId, data);

    // Notify RoomDO tracker
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'have', segmentId }));
    }

    // Direct low-latency HAVE broadcast over open WebRTC DataChannels
    const msg: PeerControlMessage = { type: 'have', segmentId };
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

  async fetchSegmentFromPeers(segmentId: string, timeoutMs = 2200): Promise<ArrayBuffer | null> {
    const holders = this.peerHave.get(segmentId);
    if (!holders || holders.size === 0) {
      return null;
    }

    // Candidate peers that currently have an open WebRTC DataChannel
    const candidates: PeerConn[] = [];
    for (const pid of holders) {
      const conn = this.peers.get(pid);
      if (conn && conn.dc && conn.dc.readyState === 'open') {
        candidates.push(conn);
      }
    }
    if (candidates.length === 0) {
      return null;
    }

    // Try up to 2 peers sequentially within the time budget
    const perPeerTimeout = Math.max(800, Math.floor(timeoutMs / Math.min(2, candidates.length)));
    for (const candidate of candidates.slice(0, 2)) {
      const data = await this.requestSegmentFromPeer(candidate, segmentId, perPeerTimeout);
      if (data) {
        return data;
      }
    }
    return null;
  }

  private requestSegmentFromPeer(
    peer: PeerConn,
    segmentId: string,
    timeoutMs: number
  ): Promise<ArrayBuffer | null> {
    if (!peer.dc || peer.dc.readyState !== 'open') {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      const reqId = this.nextReqId++;
      const timer = window.setTimeout(() => {
        this.pending.delete(reqId);
        resolve(null);
      }, timeoutMs);

      this.pending.set(reqId, {
        reqId,
        segmentId,
        peerId: peer.peerId,
        totalBytes: 0,
        totalChunks: 0,
        receivedChunks: 0,
        chunks: [],
        timer,
        resolve,
      });

      const req: PeerControlMessage = { type: 'req', reqId, segmentId };
      try {
        peer.dc!.send(JSON.stringify(req));
      } catch {
        clearTimeout(timer);
        this.pending.delete(reqId);
        resolve(null);
      }
    });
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
      // Re-announce any segments we already hold in cache
      for (const segId of this.cache.keys()) {
        ws.send(JSON.stringify({ type: 'have', segmentId: segId }));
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
      this.emitStats();
      if (!this.destroyed) {
        this.reconnectTimer = window.setTimeout(() => this.connectSignaling(), 2500);
      }
    };

    ws.onerror = () => {
      // onclose will trigger reconnect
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
          const set = this.peerHave.get(segId) || new Set<string>();
          for (const pid of holders) set.add(pid);
          this.peerHave.set(segId, set);
        }

        const suggested =
          (msg.suggestedPeers as { peerId: string; nickname: string }[] | undefined) || [];
        for (const p of suggested) {
          this.ensurePeerConnection(p.peerId, p.nickname, true);
        }
        this.emitStats();
        break;
      }

      case 'peer_joined': {
        this.viewerCount = Number(msg.viewerCount || this.viewerCount);
        const peerId = String(msg.peerId || '');
        const nickname = String(msg.nickname || '影迷');
        if (peerId && peerId !== this.peerId && this.peers.size < MAX_WEBRTC_PEERS) {
          // Deterministic tie-breaker to avoid offer glare
          const shouldInitiate = this.peerId < peerId;
          if (shouldInitiate) {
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

      case 'peer_have': {
        const peerId = String(msg.peerId || '');
        const segId = String(msg.segmentId || '');
        if (peerId && segId) {
          const set = this.peerHave.get(segId) || new Set<string>();
          set.add(peerId);
          this.peerHave.set(segId, set);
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
    const conn: PeerConn = { peerId, nickname, pc, dc: null, chunksShared: 0 };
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
        await conn.pc.setRemoteDescription(new RTCSessionDescription(payload as RTCSessionDescriptionInit));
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
        await conn.pc.setRemoteDescription(new RTCSessionDescription(payload as RTCSessionDescriptionInit));
      } catch {
        // ignore stale answer
      }
    } else if (signalType === 'ice') {
      try {
        await conn.pc.addIceCandidate(new RTCIceCandidate(payload as RTCIceCandidateInit));
      } catch {
        // ignore ice candidate errors
      }
    }
  }

  private attachDataChannel(conn: PeerConn, dc: RTCDataChannel): void {
    conn.dc = dc;
    dc.binaryType = 'arraybuffer';

    dc.onopen = () => {
      // Exchange our recent segment cache inventory with the newly connected peer
      for (const segId of this.cache.keys().slice(-15)) {
        try {
          dc.send(JSON.stringify({ type: 'have', segmentId: segId } satisfies PeerControlMessage));
        } catch {
          break;
        }
      }
      this.emitStats();
    };

    dc.onclose = () => {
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
        this.handleDataChannelChunk(ev.data);
      }
    };
  }

  private handleDataChannelControl(conn: PeerConn, msg: PeerControlMessage): void {
    switch (msg.type) {
      case 'have': {
        const set = this.peerHave.get(msg.segmentId) || new Set<string>();
        set.add(conn.peerId);
        this.peerHave.set(msg.segmentId, set);
        break;
      }

      case 'req': {
        const data = this.cache.get(msg.segmentId);
        if (!data || !conn.dc || conn.dc.readyState !== 'open') {
          try {
            conn.dc?.send(
              JSON.stringify({
                type: 'nack',
                reqId: msg.reqId,
                segmentId: msg.segmentId,
              } satisfies PeerControlMessage)
            );
          } catch {
            // ignore
          }
          return;
        }
        void this.streamSegmentToPeer(conn, msg.reqId, msg.segmentId, data);
        break;
      }

      case 'nack': {
        const pending = this.pending.get(msg.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(msg.reqId);
          pending.resolve(null);
        }
        break;
      }

      case 'meta': {
        const pending = this.pending.get(msg.reqId);
        if (pending) {
          pending.totalBytes = msg.totalBytes;
          pending.totalChunks = msg.totalChunks;
          pending.chunks = new Array<Uint8Array>(msg.totalChunks);
        }
        break;
      }
    }
  }

  private async streamSegmentToPeer(
    conn: PeerConn,
    reqId: number,
    segmentId: string,
    data: ArrayBuffer
  ): Promise<void> {
    const dc = conn.dc;
    if (!dc || dc.readyState !== 'open') return;

    const bytes = new Uint8Array(data);
    const totalChunks = Math.ceil(bytes.byteLength / CHUNK_SIZE);
    const meta: PeerControlMessage = {
      type: 'meta',
      reqId,
      segmentId,
      totalBytes: bytes.byteLength,
      totalChunks,
    };

    try {
      dc.send(JSON.stringify(meta));
      for (let i = 0; i < totalChunks; i++) {
        if (dc.readyState !== 'open') return;
        // SCTP backpressure guard
        while (dc.bufferedAmount > 512 * 1024) {
          await new Promise((r) => setTimeout(r, 10));
          if (dc.readyState !== 'open') return;
        }
        const slice = bytes.subarray(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, bytes.byteLength));
        dc.send(encodeChunkFrame(reqId, i, slice));
      }
      this.p2pUploadedBytes += bytes.byteLength;
      conn.chunksShared += 1;
      this.emitStats();
    } catch {
      // peer closed mid-transfer
    }
  }

  private handleDataChannelChunk(buf: ArrayBuffer): void {
    const { reqId, chunkIndex, payload } = decodeChunkFrame(buf);
    const pending = this.pending.get(reqId);
    if (!pending || pending.totalChunks <= 0 || chunkIndex >= pending.totalChunks) {
      return;
    }

    if (!pending.chunks[chunkIndex]) {
      pending.chunks[chunkIndex] = payload;
      pending.receivedChunks += 1;
    }

    if (pending.receivedChunks >= pending.totalChunks) {
      clearTimeout(pending.timer);
      this.pending.delete(reqId);
      const merged = new Uint8Array(pending.totalBytes);
      let offset = 0;
      for (const part of pending.chunks) {
        if (!part) {
          pending.resolve(null);
          return;
        }
        merged.set(part, offset);
        offset += part.byteLength;
      }
      pending.resolve(merged.buffer);
    }
  }

  private removePeer(peerId: string): void {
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
    for (const set of this.peerHave.values()) {
      set.delete(peerId);
    }
  }

  private reportStatsToRoom(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const openCount = Array.from(this.peers.values()).filter((p) => p.dc?.readyState === 'open').length;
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
