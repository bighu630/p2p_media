import { useCallback, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { Clock, History, Loader2, MessageSquare, Radio, RefreshCw, RotateCcw } from 'lucide-react';
import { fetchChannelSegments, fetchTimelineDanmaku, formatCountdown, formatMediaTime, formatScheduleTime } from '../lib/api';
import type { ChatMessage, PlaybackMode, PrefetchStatus, ScheduleSummary } from '../types';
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
  nextSchedule?: ScheduleSummary;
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
  nextSchedule,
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
  const segStartByFilenameRef = useRef<Map<string, number>>(new Map());
  const fragAnchorRef = useRef<FragAnchor | null>(null);
  const timelineDanmakuRef = useRef<ChatMessage[]>([]);
  const replayedIdsRef = useRef<Set<string>>(new Set());
  const lastMediaTimeRef = useRef<number>(-1);
  const onMediaTimeChangeRef = useRef(onMediaTimeChange);
  onMediaTimeChangeRef.current = onMediaTimeChange;
  const segmentDurationRef = useRef(segmentDuration);
  segmentDurationRef.current = segmentDuration;

  const [mode, setMode] = useState<PlaybackMode>('live');
  const modeRef = useRef<PlaybackMode>('live');
  modeRef.current = mode;

  const [status, setStatus] = useState<'loading' | 'playing' | 'offline'>('loading');
  // Once playback has started in the current room session, never flash back to the
  // full-screen "正在连接..." banner on node switches or transient network hiccups —
  // show only a lightweight spinner while buffering and recover silently in background.
  const [hasStarted, setHasStarted] = useState(false);
  const hasStartedRef = useRef(false);
  hasStartedRef.current = hasStarted;

  const [isBuffering, setIsBuffering] = useState(false);
  const [liveLatency, setLiveLatency] = useState<number | null>(null);
  const [displayMediaTime, setDisplayMediaTime] = useState<number | null>(null);
  const [prefetchStatus, setPrefetchStatus] = useState<PrefetchStatus | null>(null);
  const [showDanmaku, setShowDanmaku] = useState(true);
  const showDanmakuRef = useRef(showDanmaku);
  showDanmakuRef.current = showDanmaku;

  const [danmakus, setDanmakus] = useState<DanmakuBubble[]>([]);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [countdownNow, setCountdownNow] = useState(() => Date.now());
  // Only increments when admin genuinely switches to a DIFFERENT broadcast epoch
  // (ignoring the initial undefined -> epoch hydration right after page load).
  const [sourceSwitchNonce, setSourceSwitchNonce] = useState(0);

  // Tick 1s clock while waiting for a scheduled broadcast
  useEffect(() => {
    if (!nextSchedule || isLive) return;
    setCountdownNow(Date.now());
    const t = window.setInterval(() => setCountdownNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [nextSchedule?.id, nextSchedule?.startAt, isLive]);

  // Reset session state only when switching to a different channel
  useEffect(() => {
    setHasStarted(false);
    setIsBuffering(false);
    setStatus('loading');
    setMode('live');
  }, [channelId]);

  // Admin switched the room source (real epoch A -> epoch B): follow the new source in LIVE mode.
  const knownEpochRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (typeof channelEpoch !== 'number' || channelEpoch <= 0) return;
    const prev = knownEpochRef.current;
    knownEpochRef.current = channelEpoch;
    if (prev !== undefined && prev !== channelEpoch) {
      if (modeRef.current !== 'live') {
        setMode('live');
      } else {
        setSourceSwitchNonce((n) => n + 1);
      }
    }
  }, [channelEpoch]);

  // Admin stopped the room: stop at once for everyone. Admin started it again: reconnect cleanly.
  const liveRef = useRef(isLive);
  useEffect(() => {
    const prev = liveRef.current;
    liveRef.current = isLive;
    if (prev && !isLive) {
      setHasStarted(false);
      setIsBuffering(false);
      setStatus('offline');
      hlsRef.current?.stopLoad();
      videoRef.current?.pause();
    } else if (!prev && isLive && !hasStartedRef.current) {
      // Only reload if player isn't already playing (ignore initial null->channel hydration!)
      setReloadNonce((n) => n + 1);
    }
  }, [isLive]);

  // Track native HTMLVideoElement buffering state for subtle spinner overlay
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onWaiting = () => {
      if (hasStartedRef.current) setIsBuffering(true);
    };
    const onPlaying = () => {
      setHasStarted(true);
      setStatus('playing');
      setIsBuffering(false);
    };
    const onCanPlay = () => {
      setIsBuffering(false);
    };
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('stalled', onWaiting);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('canplay', onCanPlay);
    return () => {
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('stalled', onWaiting);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('canplay', onCanPlay);
    };
  }, []);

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
  }, [channelId, channelEpoch, mode, reloadNonce, sourceSwitchNonce]);

  // Keep segment media-time map populated in LIVE mode for danmaku timestamps
  // (polled gently every 60s to avoid hitting low-bandwidth origin servers)
  useEffect(() => {
    if (mode !== 'live') return;
    let active = true;
    const syncSegmentMap = async () => {
      const manifest = await fetchChannelSegments(edgeNodesRef.current, channelId);
      if (!active || !manifest) return;
      const map = segStartBySeqRef.current;
      const fnMap = segStartByFilenameRef.current;
      for (const seg of manifest.segments) {
        map.set(seg.seq, seg.mediaStartSec);
        fnMap.set(seg.filename, seg.mediaStartSec);
      }
    };
    void syncSegmentMap();
    const timer = window.setInterval(() => void syncSegmentMap(), 60_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [channelId, mode, sourceSwitchNonce]);

  // Keep P2PEngine aware of current playback mode & broadcast epoch for smart neighbor matching
  useEffect(() => {
    p2pEngine?.setPlaybackState(mode, fragAnchorRef.current?.sn ?? 0, channelEpoch);
  }, [p2pEngine, mode, channelEpoch]);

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
    if (!hasStartedRef.current) {
      setStatus('loading');
    } else {
      setIsBuffering(true);
    }
    fragAnchorRef.current = null;
    lastMediaTimeRef.current = -1;
    replayedIdsRef.current.clear();

    const playlistFile = mode === 'from-start' ? 'dvr.m3u8' : 'index.m3u8';
    const streamUrl = `${edges[0].replace(/\/+$/, '')}/hls/${encodeURIComponent(channelId)}/${playlistFile}`;
    p2pEngine.setActiveEdgeNode(edges[0]);

    let prefetcher: SegmentPrefetcher | null = null;
    let hls: Hls | null = null;
    let retryTimer: number | null = null;
    let consecutiveNetworkErrors = 0;

    const scheduleSilentRecovery = () => {
      if (retryTimer !== null || cancelled) return;
      consecutiveNetworkErrors += 1;

      if (hasStartedRef.current) {
        // Already playing: keep the video frame & show only the lightweight spinner.
        // Try in-place hls.startLoad() silently first so existing buffer is preserved!
        setIsBuffering(true);
        const delayMs = consecutiveNetworkErrors <= 3 ? 1500 : 3500;
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          if (cancelled || !liveRef.current) return;
          if (hls && consecutiveNetworkErrors <= 4) {
            hls.startLoad();
          } else {
            setReloadNonce((n) => n + 1);
          }
        }, delayMs);
      } else {
        // Not started yet: retry quietly while showing the initial waiting screen
        setStatus('offline');
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          if (!cancelled && liveRef.current) setReloadNonce((n) => n + 1);
        }, 4000);
      }
    };

    const bootPlayer = async () => {
      // In "从头开始播放" mode: first fetch server segment resource list and start sliding-window
      // concurrent P2P + multi-node HTTP prefetcher so segments are pulled ahead cleanly.
      if (mode === 'from-start') {
        prefetcher = new SegmentPrefetcher({
          channelId,
          engine: p2pEngine,
          getEdgeNodes: () => edgeNodesRef.current,
          onManifest: (manifest) => {
            const map = segStartBySeqRef.current;
            const fnMap = segStartByFilenameRef.current;
            for (const seg of manifest.segments) {
              map.set(seg.seq, seg.mediaStartSec);
              fnMap.set(seg.filename, seg.mediaStartSec);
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
          channelId,
          engine: p2pEngine,
          getEdgeNodes: () => edgeNodesRef.current,
        });

        hls = new Hls({
          lowLatencyMode: false,
          startPosition: mode === 'from-start' ? 0 : -1,
          // Stay ~6 segments (12s) behind live edge inside the 15-segment (30s) live window
          // so the WebRTC piece swarm has ample time to diffuse each segment from 1 HTTP seeder
          // to the entire room before any viewer's decoder needs it.
          liveSyncDurationCount: 6,
          // In from-start mode never auto-jump viewer forward to live edge!
          liveMaxLatencyDurationCount: mode === 'from-start' ? Infinity : 15,
          maxBufferLength: mode === 'from-start' ? 60 : 36,
          maxMaxBufferLength: 120,
          backBufferLength: mode === 'from-start' ? 60 : 30,
          nudgeOffset: 0.2,
          nudgeMaxRetry: 8,
          loader: CustomLoader as unknown as typeof Hls.DefaultConfig.loader,
        });
        hlsRef.current = hls;

        hls.loadSource(streamUrl);
        hls.attachMedia(video);

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          consecutiveNetworkErrors = 0;
          setStatus('playing');
          void video.play().catch(() => {
            // Autoplay may be blocked until user clicks play
          });
        });

        hls.on(Hls.Events.FRAG_CHANGED, (_ev, data) => {
          const sn = typeof data.frag.sn === 'number' ? data.frag.sn : Number(data.frag.sn);
          const fragUrl = (data.frag.url || '').split('?')[0];
          const fragFilename = fragUrl.slice(fragUrl.lastIndexOf('/') + 1);
          if (Number.isFinite(sn)) {
            const byName = fragFilename ? segStartByFilenameRef.current.get(fragFilename) : undefined;
            const bySeq = segStartBySeqRef.current.get(sn);
            const mediaStartSec =
              typeof byName === 'number'
                ? byName
                : typeof bySeq === 'number'
                  ? bySeq
                  : sn * segmentDurationRef.current;
            fragAnchorRef.current = {
              sn,
              fragStart: data.frag.start,
              mediaStartSec,
            };
            prefetcherRef.current?.updateCurrentSeq(sn);
            p2pEngine.setPlaybackState(modeRef.current, sn, channelEpoch);
          }
        });

        hls.on(Hls.Events.FRAG_BUFFERED, () => {
          consecutiveNetworkErrors = 0;
          setHasStarted(true);
          setStatus('playing');
          setIsBuffering(false);
          if (typeof hls?.latency === 'number' && Number.isFinite(hls.latency)) {
            setLiveLatency(Math.round(hls.latency * 10) / 10);
          }
        });

        hls.on(Hls.Events.ERROR, (_ev, data) => {
          if (data.fatal) {
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
              hls?.recoverMediaError();
            } else {
              scheduleSilentRecovery();
            }
          }
        });
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        // Safari native HLS fallback
        video.src = streamUrl;
        video.addEventListener('loadedmetadata', () => {
          setHasStarted(true);
          setStatus('playing');
          setIsBuffering(false);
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
  }, [channelId, sourceSwitchNonce, p2pEngine, mode, reloadNonce]);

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

  // Show the full-screen blocking overlay ONLY before first playback or when room is genuinely stopped.
  const showBlockingOverlay = (!hasStarted && status !== 'playing') || (!isLive && status === 'offline');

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

        {/* Lightweight Non-Blocking Buffering Spinner (after playback has started) */}
        {!showBlockingOverlay && isBuffering && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/20">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-zinc-950/75 text-white shadow-lg backdrop-blur-xs">
              <Loader2 className="h-6 w-6 animate-spin text-indigo-400" />
            </div>
          </div>
        )}

        {/* Full-Screen Initial / Room-Offline Overlay */}
        {showBlockingOverlay && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-zinc-950/85 p-6 text-center backdrop-blur-xs">
            {!isLive && nextSchedule ? (
              <div className="space-y-2">
                <div className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/15 px-3 py-1 text-xs font-medium text-amber-300">
                  <Clock className="h-3.5 w-3.5" />
                  定时开播预告 · {formatScheduleTime(nextSchedule.startAt)}
                </div>
                <p className="text-base font-semibold text-white">
                  {nextSchedule.title ||
                    nextSchedule.assetName ||
                    `${nextSchedule.sourceType.toUpperCase()} 直播`}
                </p>
                <div className="font-mono text-3xl font-bold tracking-wider text-amber-300">
                  {formatCountdown(nextSchedule.startAt, countdownNow)}
                </div>
                <p className="max-w-md text-xs text-zinc-400">
                  {nextSchedule.sourceType === 'vod_live'
                    ? '到达开播时间后将自动播放预设影片并接入 P2P 观影网络，无需刷新页面。'
                    : `到达开播时间后将自动开启 ${nextSchedule.sourceType.toUpperCase()} 直播流接收，推流接入后自动起播。`}
                </p>
              </div>
            ) : (
              <>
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
              </>
            )}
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
                status === 'playing' || hasStarted
                  ? mode === 'from-start'
                    ? 'bg-sky-400 animate-pulse'
                    : 'bg-emerald-400 animate-pulse'
                  : 'bg-zinc-600'
              }`}
            />
            {!hasStarted && status !== 'playing'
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
