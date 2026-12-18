export type SourceType = 'idle' | 'vod_live' | 'rtmp' | 'srt' | 'http_push';

export type PlaybackMode = 'live' | 'from-start';

export type ScheduleStatus = 'pending' | 'triggered' | 'failed';

export interface ScheduleSummary {
  id: string;
  title?: string;
  sourceType: SourceType;
  assetName?: string;
  startAt: number;
}

export interface Schedule {
  id: string;
  channelId: string;
  title?: string;
  sourceType: SourceType;
  assetId?: string;
  assetName?: string;
  loop: boolean;
  transcode: boolean;
  port?: number;
  startAt: number;
  status: ScheduleStatus;
  error?: string;
  createdAt: number;
  triggeredAt?: number;
}

export interface Channel {
  id: string;
  name: string;
  description: string;
  sourceType: SourceType;
  live: boolean;
  originNodeId: string;
  currentAssetId?: string;
  streamKey?: string;
  startedAt?: number;
  updatedAt: number;
  latestSeq: number;
  segmentDuration: number;
  nextSchedule?: ScheduleSummary;
}

export interface SegmentResource {
  filename: string;
  seq: number;
  duration: number;
  size: number;
  mediaStartSec: number;
  createdAt: number;
}

export interface ChannelSegmentsResponse {
  channelId: string;
  sourceType: SourceType;
  live: boolean;
  epoch: number;
  segmentDuration: number;
  windowStartSec: number;
  windowEndSec: number;
  totalSegments: number;
  segments: SegmentResource[];
}

export interface PrefetchStatus {
  active: boolean;
  totalSegments: number;
  cachedSegments: number;
  windowCached: number;
  windowSize: number;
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

export interface BackendNode {
  nodeId: string;
  role: string;
  region: string;
  publicUrl: string;
  p2pUrl: string;
  peerCount: number;
  peers: BackendPeerInfo[];
  ffmpegAvailable: boolean;
  stats: NodeStats;
  channels: Channel[];
  lastHeartbeatAt?: number;
}

export interface VideoAsset {
  id: string;
  filename: string;
  originalName: string;
  size: number;
  uploadedAt: number;
  nodeId: string;
}

export interface IngestJob {
  channelId: string;
  sourceType: SourceType;
  assetId?: string;
  inputUrl?: string;
  startedAt: number;
  lastError?: string;
  running: boolean;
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

export interface RoomSwarmStats {
  viewerCount: number;
  totalP2PBytes: number;
  totalHttpBytes: number;
  totalUploadedBytes: number;
  p2pRatio: number;
}

export interface LocalP2PStats {
  peerId: string;
  signalingConnected: boolean;
  signalingEndpoint: string;
  viewerCount: number;
  connectedPeers: { peerId: string; nickname: string; state: string; chunksShared: number }[];
  p2pDownloadedBytes: number;
  httpDownloadedBytes: number;
  p2pUploadedBytes: number;
  p2pSegments: number;
  httpSegments: number;
  cachedSegments: number;
  activeEdgeNode: string;
  roomStats: RoomSwarmStats;
}
