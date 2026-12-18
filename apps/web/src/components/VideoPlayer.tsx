import { useCallback, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { History, MessageSquare, Radio, RefreshCw, RotateCcw } from 'lucide-react';
import { fetchChannelSegments, fetchTimelineDanmaku, formatMediaTime } from '../lib/api';
import type { ChatMessage, PlaybackMode, PrefetchStatus } from '../types';
import type { P2PEngine } from '../p2p/p2pEngine';
import { createHlsP2PLoader } from '../p2p/hlsP2pLoader';
import { SegmentPrefetcher } from '../p2p/prefetcher';

interface DanmakuBubble {
  id: string;
  text: string;
  topPct: number;
}

interface FragAnchor {
  sn: number;
  fragStart: number;
  mediaStartSec: number;
}

interface VideoPlayerProps {
  channelId: string;
  channelEpoch?: number;
  segmentDuration?: number;
  edgeNodes: string[];
  p2pEngine: P2PEngine | null;
  incomingDanmaku: ChatMessage | null;
  isLive: boolean;
  onMediaTimeChange?: (mediaTimeSec: number) => void;
}

export function VideoPlayer({
  channelId,
  channelEpoch,
  segmentDuration = 2.0,
  edgeNodes,
  p2pEngine,
  incomingDanmaku,
  isLive,
  onMediaTimeChange,
}: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const prefetcherRef = useRef<SegmentPrefetcher | null>(null);

  // Node list is read through a ref so it can change (nodes joining/leaving,
  // requests landing on different nodes) without rebuilding the player.
  const edgeNodesRef = useRef(edgeNodes);
  edgeNodesRef.current = edgeNodes;

  const segStartBySeqRef = useRef<Map<number, number>>(new Map());
  const fragAnchorRef = useRef<FragAnchor | null>(null);
  const timelineDanmakuRef = useRef<ChatMessage[]>([]);
  const replayedIdsRef = useRef<Set<string>>(new Set());
  const lastMediaTimeRef = useRef<number>(-1);
  const onMediaTimeChangeRef = useRef(onMediaTimeChange);
  onMediaTimeChangeRef.current = onMediaTimeChange;

  const [mode, setMode] = useState<PlaybackMode>('live');
  const modeRef = useRef<PlaybackMode>('live');
  modeRef.current = mode;

  const [status, setStatus] = useState<'loading' | 'playing' | 'offline'>('loading');
  const [liveLatency, setLiveLatency] = useState<number | null>(null);
  const [displayMediaTime, setDisplayMediaTime] = useState<number | null>(null);
  const [prefetchStatus, setPrefetchStatus] = useState<PrefetchStatus | null>(null);
  const [showDanmaku, setShowDanmaku] = useState(true);
  const showDanmakuRef = useRef(showDanmaku);
  showDanmakuRef.current = showDanmaku;

  const [danmakus, setDanmakus] = useState<DanmakuBubble[]>([]);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Admin switched the room source (new epoch): every viewer follows the new source, in LIVE mode.
  const epochRef = useRef<number | undefined>(channelEpoch);
  useEffect(() => {
    const prev = epochRef.current;
    epochRef.current = channelEpoch;
    if (prev !== undefined && channelEpoch !== undefined && prev !== channelEpoch) {
      if (modeRef.current !== 'live') setMode('live');
    }
  }, [channelEpoch]);

  // Admin stopped the room: stop at once for everyone. Admin started it again: reconnect automatically.
  const liveRef = useRef(isLive);
  useEffect(() => {
    const prev = liveRef.current;
    liveRef.current = isLive;
    if (prev && !isLive) {
      setStatus('offline');
      hlsRef.current?.stopLoad();
      videoRef.current?.pause();
    } else if (!prev && isLive) {
      setReloadNonce((n) => n + 1);
    }
  }, [isLive]);

  const spawnBubble = useCallback((msg: ChatMessage) => {
    if (!msg.danmaku || !showDanmakuRef.current) return;
    const bubble: DanmakuBubble = {
      id: `${msg.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text: `${msg.nickname}: ${msg.text}`,
      topPct: 8 + Math.floor(Math.random() * 68),
    };
    setDanmakus((prev) => [...prev.slice(-28), bubble]);
    window.setTimeout(() => {
      setDanmakus((prev) => prev.filter((b) => b.id !== bubble.id));
    }, 9500);
  }, []);

  // Load persisted time-tagged danmaku from CF RoomDO SQLite for this channel/epoch
  useEffect(() => {
    let active = true;
    const loadHistory = async () => {
      const items = await fetchTimelineDanmaku(channelId, channelEpoch);
      if (!active) return;
      timelineDanmakuRef.current = items;
    };
    void loadHistory();
    return () => {
      active = false;
    };
  }, [channelId, channelEpoch, mode, reloadNonce]);

  // Keep segment media-time map populated even in LIVE mode so sent danmaku get accurate mediaTimeSec
  useEffect(() => {
    let active = true;
    const syncSegmentMap = async () => {
      const manifest = await fetchChannelSegments(edgeNodesRef.current, channelId);
      if (!active || !manifest) return;
      const map = segStartBySeqRef.current;
      for (const seg of manifest.segments) {
        map.set(seg.seq, seg.mediaStartSec);
      }
    };
    void syncSegmentMap();
    const timer = window.setInterval(() => void syncSegmentMap(), 12_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [channelId, channelEpoch]);

  // Handle newly arriving live danmaku messages
  useEffect(() => {
    if (!incomingDanmaku) return;

    // Record into local timeline cache so scrubbing/replaying includes newly sent messages
    if (
      incomingDanmaku.danmaku &&
      typeof incomingDanmaku.mediaTimeSec === 'number' &&
      !timelineDanmakuRef.current.some((m) => m.id === incomingDanmaku.id)
    ) {
      timelineDanmakuRef.current = [...timelineDanmakuRef.current, incomingDanmaku].sort(
        (a, b) => (a.mediaTimeSec ?? 0) - (b.mediaTimeSec ?? 0)
      );
    }

    if (!incomingDanmaku.danmaku || !showDanmakuRef.current) return;

    const isSelf = Boolean(p2pEngine && incomingDanmaku.peerId === p2pEngine.peerId);
    const currentMedia = lastMediaTimeRef.current;
    const nearCurrentTime =
      typeof incomingDanmaku.mediaTimeSec === 'number' &&
      currentMedia >= 0 &&
      Math.abs(incomingDanmaku.mediaTimeSec - currentMedia) <= 3.5;

    // In LIVE mode float immediately; in From-Start replay mode float immediately if sent by self
    // or matching the viewer's current playback timestamp (otherwise it will replay at its exact moment).
    if (modeRef.current === 'live' || isSelf || nearCurrentTime) {
      replayedIdsRef.current.add(incomingDanmaku.id);
      spawnBubble(incomingDanmaku);
    }
  }, [incomingDanmaku, p2pEngine, spawnBubble]);

  // Periodic stream-time tracker & time-tagged historical danmaku replay engine
  useEffect(() => {
    const timer = window.setInterval(() => {
      const video = videoRef.current;
      const anchor = fragAnchorRef.current;
      if (!video || !anchor || video.readyState < 2) return;

      const offsetInFrag = Math.max(0, video.currentTime - anchor.fragStart);
      const currentMediaSec = Math.round((anchor.mediaStartSec + offsetInFrag) * 10) / 10;

      setDisplayMediaTime(currentMediaSec);
      onMediaTimeChangeRef.current?.(currentMediaSec);

      const prevTime = lastMediaTimeRef.current;
      lastMediaTimeRef.current = currentMediaSec;

      if (video.paused || !showDanmakuRef.current) return;

      // Detect seek / initial jump -> reset replay watermark without dumping skipped danmaku
      if (prevTime < 0 || Math.abs(currentMediaSec - prevTime) > 3.5) {
        if (prevTime >= 0 && currentMediaSec < prevTime) {
          // User sought backwards: allow danmaku at/after the new position to replay again
          for (const item of timelineDanmakuRef.current) {
            if (typeof item.mediaTimeSec === 'number' && item.mediaTimeSec >= currentMediaSec - 0.5) {
              replayedIdsRef.current.delete(item.id);
            }
          }
        }
        return;
      }

      // Replay time-tagged historical danmaku whose timestamp falls in (prevTime, currentMediaSec]
      if (modeRef.current === 'from-start' && currentMediaSec > prevTime) {
        const list = timelineDanmakuRef.current;
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          const t = item.mediaTimeSec;
          if (typeof t !== 'number') continue;
          if (t > currentMediaSec) break;
          if (t > prevTime && t <= currentMediaSec && !replayedIdsRef.current.has(item.id)) {
            replayedIdsRef.current.add(item.id);
            spawnBubble(item);
          }
        }
      }
    }, 200);

    return () => clearInterval(timer);
  }, [spawnBubble]);

  // Core HLS + P2P + From-Start Prefetcher lifecycle
  useEffect(() => {
    const video = videoRef.current;
    const edges = edgeNodesRef.current.filter(Boolean);
    if (!video || !p2pEngine || edges.length === 0) return;

    let cancelled = false;
    setStatus('loading');
    fragAnchorRef.current = null;
    lastMediaTimeRef.current = -1;
    replayedIdsRef.current.clear();

    const playlistFile = mode === 'from-start' ? 'dvr.m3u8' : 'index.m3u8';
    const streamUrl = `${edges[0].replace(/\/+$/, '')}/hls/${encodeURIComponent(channelId)}/${playlistFile}`;
    p2pEngine.setActiveEdgeNode(edges[0]);

    let prefetcher: SegmentPrefetcher | null = null;
    let hls: Hls | null = null;
    let retryTimer: number | null = null;
    const scheduleRetry = () => {
      // The room is still live (e.g. edge still catching up after a source switch):
      // retry quietly instead of leaving the viewer on an error screen.
      if (retryTimer !== null || cancelled) return;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (!cancelled && liveRef.current) setReloadNonce((n) => n + 1);
      }, 4000);
    };

    const bootPlayer = async () => {
      // In "从头开始播放" mode: first fetch server segment resource list and start sliding-window
      // concurrent P2P + multi-node HTTP prefetcher so segments are pulled ahead aggressively.
      if (mode === 'from-start') {
        prefetcher = new SegmentPrefetcher({
          channelId,
          engine: p2pEngine,
          getEdgeNodes: () => edgeNodesRef.current,
          onManifest: (manifest) => {
            const map = segStartBySeqRef.current;
            for (const seg of manifest.segments) {
              map.set(seg.seq, seg.mediaStartSec);
            }
          },
          onStatus: (st) => {
            if (!cancelled) setPrefetchStatus(st);
          },
        });
        prefetcherRef.current = prefetcher;
        await prefetcher.start();
        if (cancelled) return;
      } else {
        setPrefetchStatus(null);
      }

      if (Hls.isSupported()) {
        const CustomLoader = createHlsP2PLoader({
          engine: p2pEngine,
          getEdgeNodes: () => edgeNodesRef.current,
        });

        hls = new Hls({
          lowLatencyMode: false,
          startPosition: mode === 'from-start' ? 0 : -1,
          liveSyncDurationCount: 3,
          // In from-start mode never auto-jump viewer forward to live edge!
          liveMaxLatencyDurationCount: mode === 'from-start' ? Infinity : 20,
          maxBufferLength: mode === 'from-start' ? 60 : 30,
          maxMaxBufferLength: 120,
          backBufferLength: mode === 'from-start' ? 60 : 20,
          nudgeOffset: 0.2,
          nudgeMaxRetry: 8,
          loader: CustomLoader as unknown as typeof Hls.DefaultConfig.loader,
        });
        hlsRef.current = hls;

        hls.loadSource(streamUrl);
        hls.attachMedia(video);

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          setStatus('playing');
          // Let hls.js startPosition: 0 seek cleanly to the first fragment's actual PTS
          // instead of forcing video.currentTime = 0 (which triggers an abort/stall when
          // fragment 0's PTS is non-zero).
          void video.play().catch(() => {
            // Autoplay may be blocked until user clicks play
          });
        });

        hls.on(Hls.Events.FRAG_CHANGED, (_ev, data) => {
          const sn = typeof data.frag.sn === 'number' ? data.frag.sn : Number(data.frag.sn);
          if (Number.isFinite(sn)) {
            const mappedStart = segStartBySeqRef.current.get(sn);
            const mediaStartSec =
              typeof mappedStart === 'number' ? mappedStart : sn * segmentDuration;
            fragAnchorRef.current = {
              sn,
              fragStart: data.frag.start,
              mediaStartSec,
            };
            prefetcherRef.current?.updateCurrentSeq(sn);
          }
        });

        hls.on(Hls.Events.FRAG_BUFFERED, () => {
          setStatus('playing');
          if (typeof hls?.latency === 'number' && Number.isFinite(hls.latency)) {
            setLiveLatency(Math.round(hls.latency * 10) / 10);
          }
        });

        hls.on(Hls.Events.ERROR, (_ev, data) => {
          if (data.fatal) {
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
              hls?.recoverMediaError();
            } else {
              setStatus('offline');
              scheduleRetry();
            }
          }
        });
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        // Safari native HLS fallback
        video.src = streamUrl;
        video.addEventListener('loadedmetadata', () => {
          setStatus('playing');
          if (mode === 'from-start') {
            video.currentTime = 0;
          }
          void video.play().catch(() => {});
        });
      }
    };

    void bootPlayer();

    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      prefetcher?.stop();
      prefetcherRef.current = null;
      hls?.destroy();
      hlsRef.current = null;
    };
  }, [channelId, channelEpoch, p2pEngine, mode, reloadNonce, segmentDuration]);

  const handlePlayFromStart = () => {
    replayedIdsRef.current.clear();
    lastMediaTimeRef.current = -1;
    if (mode === 'from-start') {
      const video = videoRef.current;
      if (video) {
        video.currentTime = 0;
        void video.play().catch(() => {});
      }
    } else {
      setMode('from-start');
    }
  };

  const handleJumpToLiveEdge = () => {
    if (mode !== 'live') {
      setMode('live');
      return;
    }
    const hls = hlsRef.current;
    const video = videoRef.current;
    if (hls && video && typeof hls.liveSyncPosition === 'number' && hls.liveSyncPosition > 0) {
      video.currentTime = hls.liveSyncPosition;
      void video.play().catch(() => {});
    }
  };

  return (
    <div className="overflow-hidden rounded-2xl border border-zinc-800 bg-black shadow-2xl">
      <div className="relative aspect-video w-full bg-zinc-950">
        <video
          ref={videoRef}
          controls
          playsInline
          autoPlay
          muted
          className="h-full w-full object-contain"
        />

        {/* Floating Danmaku Layer */}
        {showDanmaku && (
          <div className="pointer-events-none absolute inset-0 overflow-hidden">
            {danmakus.map((d) => (
              <div
                key={d.id}
                style={{ top: `${d.topPct}%` }}
                className="danmaku-item absolute right-0 text-sm font-semibold text-white/95"
              >
                {d.text}
              </div>
            ))}
          </div>
        )}

        {/* Offline / Loading Overlay */}
        {status !== 'playing' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-zinc-950/85 p-6 text-center backdrop-blur-xs">
            <Radio
              className={`mb-3 h-10 w-10 ${
                status === 'loading' ? 'animate-pulse text-indigo-400' : 'text-zinc-500'
              }`}
            />
            <p className="text-base font-semibold text-white">
              {status === 'loading'
                ? mode === 'from-start'
                  ? '正在拉取历史分片列表并启动 P2P 并发预取...'
                  : '正在连接分布式 P2P 直播流...'
                : isLive
                  ? '流正在缓冲或暂时不可达'
                  : '当前放映厅尚未开播'}
            </p>
            <p className="mt-1 max-w-md text-xs text-zinc-400">
              管理员可在「管理后台」上传影片启动实时直播，或通过 RTMP / SRT / HTTP 协议推流到任意后端节点。
            </p>
            <button
              onClick={() => setReloadNonce((n) => n + 1)}
              className="mt-4 flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重新拉流
            </button>
          </div>
        )}
      </div>

      {/* Live & From-Start Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/90 bg-zinc-900/90 px-4 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`flex items-center gap-1.5 font-medium ${
              mode === 'from-start' ? 'text-sky-400' : 'text-emerald-400'
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                status === 'playing'
                  ? mode === 'from-start'
                    ? 'bg-sky-400 animate-pulse'
                    : 'bg-emerald-400 animate-pulse'
                  : 'bg-zinc-600'
              }`}
            />
            {status !== 'playing'
              ? '等待信号'
              : mode === 'from-start'
                ? '从头回看中'
                : 'LIVE 同步中'}
          </span>

          {displayMediaTime !== null && (
            <span className="rounded bg-zinc-800 px-2 py-0.5 font-mono text-zinc-300">
              {formatMediaTime(displayMediaTime)}
            </span>
          )}

          {mode === 'live' && liveLatency !== null && (
            <span className="rounded bg-zinc-800 px-2 py-0.5 text-zinc-300">
              延迟 {liveLatency}s
            </span>
          )}

          {mode === 'from-start' && prefetchStatus && prefetchStatus.totalSegments > 0 && (
            <span
              title="当前滑动预取窗口已缓存分片数 / 服务端可回看总分片数"
              className="flex items-center gap-1 rounded bg-sky-500/15 border border-sky-500/30 px-2 py-0.5 text-sky-300"
            >
              <History className="h-3 w-3" />
              预取 {prefetchStatus.windowCached}/{prefetchStatus.windowSize} (总 {prefetchStatus.totalSegments} 片)
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={handlePlayFromStart}
            className={`flex items-center gap-1 rounded-md border px-2.5 py-1 cursor-pointer transition-colors ${
              mode === 'from-start'
                ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
                : 'border-zinc-700 bg-zinc-800 text-zinc-200 hover:bg-zinc-700'
            }`}
          >
            <RotateCcw className="h-3 w-3" />
            从头开始播放
          </button>

          <button
            onClick={handleJumpToLiveEdge}
            className={`rounded-md border px-2.5 py-1 cursor-pointer transition-colors ${
              mode === 'live'
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : 'border-zinc-700 bg-zinc-800 text-zinc-200 hover:bg-zinc-700'
            }`}
          >
            回到直播最新点
          </button>

          <button
            onClick={() => setShowDanmaku((v) => !v)}
            className={`flex items-center gap-1 rounded-md border px-2.5 py-1 cursor-pointer ${
              showDanmaku
                ? 'border-indigo-500/40 bg-indigo-500/15 text-indigo-300'
                : 'border-zinc-700 bg-zinc-800 text-zinc-400'
            }`}
          >
            <MessageSquare className="h-3 w-3" />
            弹幕 {showDanmaku ? '开' : '关'}
          </button>
        </div>
      </div>
    </div>
  );
}
