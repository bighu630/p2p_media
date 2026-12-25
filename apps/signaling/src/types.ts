export interface Env {
  ROOM_DO: DurableObjectNamespace;
  REGISTRY_DO: DurableObjectNamespace;
  ADMIN_TOKEN: string;
}

export interface ScheduleSummary {
  id: string;
  title?: string;
  sourceType: 'idle' | 'vod_live' | 'rtmp' | 'srt' | 'http_push';
  assetName?: string;
  startAt: number;
}

export interface PublicChannel {
  id: string;
  name: string;
  description: string;
  sourceType: 'idle' | 'vod_live' | 'rtmp' | 'srt' | 'http_push';
  live: boolean;
  originNodeId: string;
  currentAssetId?: string;
  startedAt?: number;
  updatedAt: number;
  latestSeq: number;
  segmentDuration: number;
  nextSchedule?: ScheduleSummary;
}

export interface NodeStats {
  originBytes: number;
  p2pReceivedBytes: number;
  p2pSentBytes: number;
  httpServedBytes: number;
  cacheHits: number;
  cacheMisses: number;
  cachedSegments: number;
  cacheUsedBytes: number;
  cacheMaxBytes: number;
}

export interface BackendPeerInfo {
  nodeId: string;
  p2pUrl: string;
  publicUrl: string;
  role: string;
  region: string;
  lastSeen: number;
  latencyMs: number;
  channels?: string[];
}

export interface BackendNodeRecord {
  nodeId: string;
  role: string;
  region: string;
  publicUrl: string;
  p2pUrl: string;
  peerCount: number;
  peers: BackendPeerInfo[];
  ffmpegAvailable: boolean;
  stats: NodeStats;
  channels: PublicChannel[];
  timestamp: number;
  lastHeartbeatAt: number;
}

export interface ChatMessage {
  id: string;
  peerId: string;
  nickname: string;
  text: string;
  danmaku: boolean;
  timestamp: number;
  epoch?: number;
  mediaTimeSec?: number;
}

export interface PeerAttachment {
  peerId: string;
  nickname: string;
  joinedAt: number;
}

export type PlaybackMode = 'live' | 'from-start';

export type ClientToRoomMessage =
  | {
      type: 'signal';
      targetPeerId: string;
      signalType: 'offer' | 'answer' | 'ice';
      payload: unknown;
    }
  | {
      type: 'have';
      segmentId: string;
      partial?: boolean;
      totalBytes?: number;
      totalPieces?: number;
    }
  | {
      type: 'claim_segment';
      claimId: number;
      segmentId: string;
      openPeers?: string[];
      urgent?: boolean;
      retried?: boolean;
      epoch?: number;
    }
  | {
      type: 'release_claim';
      segmentId: string;
    }
  | {
      type: 'peer_state';
      mode: PlaybackMode;
      seq: number;
      openPeers: string[];
    }
  | {
      type: 'need_peers';
      exclude?: string[];
      mode?: PlaybackMode;
      seq?: number;
    }
  | {
      type: 'playlist_req';
      reqId: number;
      kind: 'live' | 'dvr';
      forceHttp?: boolean;
      epoch?: number;
    }
  | {
      type: 'playlist_pub';
      kind: 'live' | 'dvr';
      text?: string;
      edgeUrl?: string;
      failed?: boolean;
      epoch?: number;
    }
  | {
      type: 'chat';
      text: string;
      danmaku?: boolean;
      epoch?: number;
      mediaTimeSec?: number;
    }
  | {
      type: 'get_timeline_danmaku';
      epoch?: number;
      fromSec?: number;
      toSec?: number;
    }
  | {
      type: 'stats';
      p2pBytes: number;
      httpBytes: number;
      uploadedBytes: number;
      connectedPeers: number;
    }
  | {
      type: 'ping';
    };
