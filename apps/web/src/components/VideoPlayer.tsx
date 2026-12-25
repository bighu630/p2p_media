import { useCallback, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  Clock,
  Expand,
  History,
  Loader2,
  Maximize2,
  MessageSquare,
  MessageSquareOff,
  Minimize2,
  PanelRight,
  Pause,
  PictureInPicture2,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  Send,
  Shrink,
  SlidersHorizontal,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  fetchChannelSegments,
  fetchTimelineDanmaku,
  formatCountdown,
  formatMediaTime,
  formatScheduleTime,
} from '../lib/api';
import type { ChatMessage, PlaybackMode, PrefetchStatus, ScheduleSummary } from '../types';
import type { P2PEngine } from '../p2p/p2pEngine';
import { createHlsP2PLoader } from '../p2p/hlsP2pLoader';
import { SegmentPrefetcher } from '../p2p/prefetcher';

interface DanmakuBubble {
  id: string;
  text: string;
  track: number;
  topPct: number;
  durationSec: number;
  isSelf: boolean;
}

interface DanmakuPrefs {
  enabled: boolean;
  opacity: number; // 0.4 | 0.7 | 0.9 | 1
  size: 'sm' | 'md' | 'lg';
  area: 'half' | 'threeQuarter' | 'full';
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
  webFullscreen?: boolean;
  onToggleWebFullscreen?: () => void;
  chatOpen?: boolean;
  onToggleChat?: () => void;
  onSendDanmaku?: (text: string) => void;
}

const DANMAKU_PREFS_KEY = 'meshcinema_danmaku_prefs_v1';
const DEFAULT_DANMAKU_PREFS: DanmakuPrefs = {
  enabled: true,
  opacity: 0.92,
  size: 'md',
  area: 'threeQuarter',
};

const AREA_MAX_TRACKS: Record<DanmakuPrefs['area'], number> = {
  half: 5,
  threeQuarter: 8,
  full: 10,
};

const SIZE_CLASS: Record<DanmakuPrefs['size'], string> = {
  sm: 'text-xs sm:text-sm',
  md: 'text-sm sm:text-base',
  lg: 'text-base sm:text-lg',
};

const SIZE_CHAR_PX: Record<DanmakuPrefs['size'], number> = {
  sm: 13,
  md: 15,
  lg: 18,
};

const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2];

function loadDanmakuPrefs(): DanmakuPrefs {
  try {
    const raw = localStorage.getItem(DANMAKU_PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DanmakuPrefs>;
      return {
        enabled: parsed.enabled ?? DEFAULT_DANMAKU_PREFS.enabled,
        opacity:
          typeof parsed.opacity === 'number' && parsed.opacity >= 0.3 && parsed.opacity <= 1
            ? parsed.opacity
            : DEFAULT_DANMAKU_PREFS.opacity,
        size: parsed.size === 'sm' || parsed.size === 'md' || parsed.size === 'lg' ? parsed.size : 'md',
        area:
          parsed.area === 'half' || parsed.area === 'threeQuarter' || parsed.area === 'full'
            ? parsed.area
            : 'threeQuarter',
      };
    }
  } catch {
    // ignore
  }
  return DEFAULT_DANMAKU_PREFS;
}

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  return Boolean((el as HTMLElement).isContentEditable);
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
  webFullscreen = false,
  onToggleWebFullscreen,
  chatOpen = true,
  onToggleChat,
  onSendDanmaku,
}: VideoPlayerProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const prefetcherRef = useRef<SegmentPrefetcher | null>(null);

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

  // Danmaku layout & track scheduling state
  const stageWidthRef = useRef<number>(960);
  const [stageWidth, setStageWidth] = useState<number>(960);
  const trackFreeAtRef = useRef<number[]>(new Array(12).fill(0));
  const [danmakuPrefs, setDanmakuPrefs] = useState<DanmakuPrefs>(loadDanmakuPrefs);
  const danmakuPrefsRef = useRef(danmakuPrefs);
  danmakuPrefsRef.current = danmakuPrefs;
  const [dmSettingsOpen, setDmSettingsOpen] = useState(false);

  const [mode, setMode] = useState<PlaybackMode>('live');
  const modeRef = useRef<PlaybackMode>('live');
  modeRef.current = mode;

  const [status, setStatus] = useState<'loading' | 'playing' | 'offline'>('loading');
  const [hasStarted, setHasStarted] = useState(false);
  const hasStartedRef = useRef(false);
  hasStartedRef.current = hasStarted;

  const [isBuffering, setIsBuffering] = useState(false);
  const [isPaused, setIsPaused] = useState(true);
  const [isMuted, setIsMuted] = useState(true);
  const [volume, setVolume] = useState(0.8);
  const prevVolumeRef = useRef(0.8);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [rateMenuOpen, setRateMenuOpen] = useState(false);
  const [isOsFullscreen, setIsOsFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [inlineDanmaku, setInlineDanmaku] = useState('');
  const [inlineInputFocused, setInlineInputFocused] = useState(false);
  const [controlsHovered, setControlsHovered] = useState(false);
  const [seekHoverTime, setSeekHoverTime] = useState<{ pct: number; sec: number } | null>(null);
  const [flashIcon, setFlashIcon] = useState<'play' | 'pause' | null>(null);

  const hideControlsTimerRef = useRef<number | null>(null);
  const clickTimerRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);

  const [liveLatency, setLiveLatency] = useState<number | null>(null);
  const [displayMediaTime, setDisplayMediaTime] = useState<number | null>(null);
  const [prefetchStatus, setPrefetchStatus] = useState<PrefetchStatus | null>(null);
  const [danmakus, setDanmakus] = useState<DanmakuBubble[]>([]);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [countdownNow, setCountdownNow] = useState(() => Date.now());
  const [sourceSwitchNonce, setSourceSwitchNonce] = useState(0);

  // Persist danmaku prefs
  useEffect(() => {
    try {
      localStorage.setItem(DANMAKU_PREFS_KEY, JSON.stringify(danmakuPrefs));
    } catch {
      // ignore
    }
  }, [danmakuPrefs]);

  // Measure video stage width accurately so danmaku travel exact container width across all screen modes
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const updateWidth = () => {
      const w = Math.max(320, Math.round(el.clientWidth));
      stageWidthRef.current = w;
      setStageWidth(w);
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Track OS Fullscreen changes cleanly
  useEffect(() => {
    const onFsChange = () => {
      const fsEl =
        document.fullscreenElement ||
        (document as unknown as { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ||
        null;
      setIsOsFullscreen(Boolean(fsEl));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
    };
  }, []);

  // Auto-hide custom player controls after 2.5s of mouse inactivity while playing
  const scheduleHideControls = useCallback(() => {
    if (hideControlsTimerRef.current !== null) {
      window.clearTimeout(hideControlsTimerRef.current);
      hideControlsTimerRef.current = null;
    }
    setControlsVisible(true);
    if (isPaused || controlsHovered || inlineInputFocused || dmSettingsOpen || rateMenuOpen) {
      return;
    }
    hideControlsTimerRef.current = window.setTimeout(() => {
      setControlsVisible(false);
    }, 2500);
  }, [isPaused, controlsHovered, inlineInputFocused, dmSettingsOpen, rateMenuOpen]);

  useEffect(() => {
    scheduleHideControls();
    return () => {
      if (hideControlsTimerRef.current !== null) {
        window.clearTimeout(hideControlsTimerRef.current);
      }
    };
  }, [scheduleHideControls]);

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
    setDanmakus([]);
    trackFreeAtRef.current.fill(0);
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
      setReloadNonce((n) => n + 1);
    }
  }, [isLive]);

  // Track native HTMLVideoElement playback, volume, mute, and buffer state
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const syncBuffer = () => {
      if (video.buffered.length > 0) {
        setBufferedEnd(video.buffered.end(video.buffered.length - 1));
      }
    };
    const onWaiting = () => {
      if (hasStartedRef.current) setIsBuffering(true);
    };
    const onPlaying = () => {
      setHasStarted(true);
      setStatus('playing');
      setIsBuffering(false);
      setIsPaused(false);
    };
    const onPause = () => {
      setIsPaused(true);
      setControlsVisible(true);
    };
    const onCanPlay = () => {
      setIsBuffering(false);
    };
    const onVolumeChange = () => {
      setIsMuted(video.muted || video.volume === 0);
      if (!video.muted && video.volume > 0) {
        setVolume(video.volume);
        prevVolumeRef.current = video.volume;
      }
    };
    const onTimeUpdate = () => {
      setCurrentTime(video.currentTime || 0);
      if (Number.isFinite(video.duration) && video.duration > 0) {
        setDuration(video.duration);
      }
      syncBuffer();
    };
    const onDurationChange = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) {
        setDuration(video.duration);
      }
    };
    const onRateChange = () => {
      setPlaybackRate(video.playbackRate || 1);
    };

    video.addEventListener('waiting', onWaiting);
    video.addEventListener('stalled', onWaiting);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('pause', onPause);
    video.addEventListener('canplay', onCanPlay);
    video.addEventListener('volumechange', onVolumeChange);
    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('progress', syncBuffer);
    video.addEventListener('durationchange', onDurationChange);
    video.addEventListener('ratechange', onRateChange);

    // Initial sync
    setIsMuted(video.muted);
    setIsPaused(video.paused);

    return () => {
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('stalled', onWaiting);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('volumechange', onVolumeChange);
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('progress', syncBuffer);
      video.removeEventListener('durationchange', onDurationChange);
      video.removeEventListener('ratechange', onRateChange);
    };
  }, []);

  /**
   * Track-scheduled danmaku spawner:
   * - Assigns a non-overlapping horizontal lane based on container width & text width.
   * - Computes uniform scroll speed (~150 px/s) so short and long danmaku glide evenly
   *   across normal, web-fullscreen, and OS-fullscreen viewports.
   * - Cleaned up via `onAnimationEnd` (never prematurely dropped when paused!).
   */
  const spawnBubble = useCallback((msg: ChatMessage, isSelf = false) => {
    const prefs = danmakuPrefsRef.current;
    if (!msg.danmaku || !prefs.enabled) return;

    const now = performance.now();
    const maxTracks = AREA_MAX_TRACKS[prefs.area];
    const stageW = Math.max(320, stageWidthRef.current);
    const charPx = SIZE_CHAR_PX[prefs.size];
    const estimatedTextW = Math.max(48, msg.text.length * charPx + (isSelf ? 24 : 0));

    // Uniform speed ~145-165 px/s across the entire stage + own width
    const totalDistPx = stageW + estimatedTextW;
    const targetSpeed = Math.max(130, Math.min(185, stageW * 0.165));
    const durationSec = Math.round(Math.max(7.5, Math.min(13.5, totalDistPx / targetSpeed)) * 10) / 10;
    const clearTimeMs = ((estimatedTextW + 56) / (totalDistPx / durationSec)) * 1000;

    // Pick first free lane top-to-bottom; if all occupied, pick earliest-clearing lane
    const tracks = trackFreeAtRef.current;
    let chosenTrack = 0;
    let earliestFree = Infinity;
    for (let i = 0; i < maxTracks; i++) {
      if (tracks[i] <= now) {
        chosenTrack = i;
        break;
      }
      if (tracks[i] < earliestFree) {
        earliestFree = tracks[i];
        chosenTrack = i;
      }
    }
    tracks[chosenTrack] = now + clearTimeMs;

    const topPct = 5 + chosenTrack * 8.2;
    const bubble: DanmakuBubble = {
      id: `${msg.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text: msg.text,
      track: chosenTrack,
      topPct,
      durationSec,
      isSelf,
    };

    setDanmakus((prev) => [...prev.slice(-45), bubble]);
  }, []);

  const removeBubble = useCallback((id: string) => {
    setDanmakus((prev) => prev.filter((b) => b.id !== id));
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

    if (
      incomingDanmaku.danmaku &&
      typeof incomingDanmaku.mediaTimeSec === 'number' &&
      !timelineDanmakuRef.current.some((m) => m.id === incomingDanmaku.id)
    ) {
      timelineDanmakuRef.current = [...timelineDanmakuRef.current, incomingDanmaku].sort(
        (a, b) => (a.mediaTimeSec ?? 0) - (b.mediaTimeSec ?? 0)
      );
    }

    if (!incomingDanmaku.danmaku || !danmakuPrefsRef.current.enabled) return;

    const isSelf = Boolean(p2pEngine && incomingDanmaku.peerId === p2pEngine.peerId);
    const currentMedia = lastMediaTimeRef.current;
    const nearCurrentTime =
      typeof incomingDanmaku.mediaTimeSec === 'number' &&
      currentMedia >= 0 &&
      Math.abs(incomingDanmaku.mediaTimeSec - currentMedia) <= 3.5;

    if (modeRef.current === 'live' || isSelf || nearCurrentTime) {
      replayedIdsRef.current.add(incomingDanmaku.id);
      spawnBubble(incomingDanmaku, isSelf);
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

      if (video.paused || !danmakuPrefsRef.current.enabled) return;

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

      if (modeRef.current === 'from-start' && currentMediaSec > prevTime) {
        const list = timelineDanmakuRef.current;
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          const t = item.mediaTimeSec;
          if (typeof t !== 'number') continue;
          if (t > currentMediaSec) break;
          if (t > prevTime && t <= currentMediaSec && !replayedIdsRef.current.has(item.id)) {
            replayedIdsRef.current.add(item.id);
            spawnBubble(item, false);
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
        setStatus('offline');
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          if (!cancelled && liveRef.current) setReloadNonce((n) => n + 1);
        }, 4000);
      }
    };

    const bootPlayer = async () => {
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
          liveSyncDurationCount: 6,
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

  // Playback control helpers
  const triggerFlash = useCallback((kind: 'play' | 'pause') => {
    setFlashIcon(kind);
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => setFlashIcon(null), 550);
  }, []);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      void video.play().catch(() => {});
      triggerFlash('play');
    } else {
      video.pause();
      triggerFlash('pause');
    }
  }, [triggerFlash]);

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.muted || video.volume === 0) {
      video.muted = false;
      video.volume = prevVolumeRef.current > 0.05 ? prevVolumeRef.current : 0.8;
    } else {
      prevVolumeRef.current = video.volume;
      video.muted = true;
    }
  }, []);

  const handleVolumeSlider = (nextVol: number) => {
    const video = videoRef.current;
    if (!video) return;
    const clamped = Math.max(0, Math.min(1, nextVol));
    video.volume = clamped;
    video.muted = clamped === 0;
    setVolume(clamped);
    if (clamped > 0) prevVolumeRef.current = clamped;
  };

  const toggleOsFullscreen = useCallback(async () => {
    const stage = stageRef.current;
    const video = videoRef.current;
    if (!stage) return;

    const fsEl =
      document.fullscreenElement ||
      (document as unknown as { webkitFullscreenElement?: Element | null }).webkitFullscreenElement;

    try {
      if (fsEl) {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else {
          const doc = document as unknown as { webkitExitFullscreen?: () => Promise<void> };
          await doc.webkitExitFullscreen?.();
        }
      } else if (stage.requestFullscreen) {
        await stage.requestFullscreen();
      } else {
        const el = stage as unknown as { webkitRequestFullscreen?: () => Promise<void> };
        if (el.webkitRequestFullscreen) {
          await el.webkitRequestFullscreen();
        } else {
          // iOS Safari fallback
          const v = video as unknown as { webkitEnterFullscreen?: () => void };
          v?.webkitEnterFullscreen?.();
        }
      }
    } catch {
      // ignore fullscreen gesture errors
    }
  }, []);

  const togglePiP = useCallback(async () => {
    const video = videoRef.current;
    if (!video || !document.pictureInPictureEnabled) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await video.requestPictureInPicture();
      }
    } catch {
      // ignore PiP errors
    }
  }, []);

  const handleStageClick = () => {
    setDmSettingsOpen(false);
    setRateMenuOpen(false);
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
      void toggleOsFullscreen();
      return;
    }
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;
      togglePlay();
    }, 210);
  };

  // Keyboard shortcuts (automatically disabled when user is typing in any input)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(document.activeElement)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const video = videoRef.current;
      switch (e.key.toLowerCase()) {
        case ' ':
        case 'k':
          e.preventDefault();
          togglePlay();
          scheduleHideControls();
          break;
        case 'f':
          e.preventDefault();
          void toggleOsFullscreen();
          break;
        case 'w':
        case 't':
          if (onToggleWebFullscreen) {
            e.preventDefault();
            onToggleWebFullscreen();
          }
          break;
        case 'escape':
          if (webFullscreen && !document.fullscreenElement && onToggleWebFullscreen) {
            e.preventDefault();
            onToggleWebFullscreen();
          }
          break;
        case 'm':
          e.preventDefault();
          toggleMute();
          scheduleHideControls();
          break;
        case 'd':
          e.preventDefault();
          setDanmakuPrefs((prev) => ({ ...prev, enabled: !prev.enabled }));
          scheduleHideControls();
          break;
        case 'arrowleft':
          if (video && modeRef.current === 'from-start') {
            e.preventDefault();
            video.currentTime = Math.max(0, video.currentTime - 10);
            scheduleHideControls();
          }
          break;
        case 'arrowright':
          if (video && modeRef.current === 'from-start') {
            e.preventDefault();
            const maxT = Number.isFinite(video.duration) ? video.duration : video.currentTime + 10;
            video.currentTime = Math.min(maxT, video.currentTime + 10);
            scheduleHideControls();
          }
          break;
        case 'arrowup':
          if (video) {
            e.preventDefault();
            const next = Math.min(1, (video.muted ? 0 : video.volume) + 0.1);
            video.muted = false;
            video.volume = next;
            setVolume(next);
            scheduleHideControls();
          }
          break;
        case 'arrowdown':
          if (video) {
            e.preventDefault();
            const next = Math.max(0, video.volume - 0.1);
            video.volume = next;
            video.muted = next === 0;
            setVolume(next);
            scheduleHideControls();
          }
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [togglePlay, toggleOsFullscreen, toggleMute, webFullscreen, onToggleWebFullscreen, scheduleHideControls]);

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

  const handleSeekBarClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (mode !== 'from-start' || !videoRef.current || duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    videoRef.current.currentTime = pct * duration;
  };

  const handleSeekBarMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (mode !== 'from-start' || duration <= 0) {
      setSeekHoverTime(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    setSeekHoverTime({ pct: pct * 100, sec: pct * duration });
  };

  const handleInlineDanmakuSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = inlineDanmaku.trim();
    if (!clean || !onSendDanmaku) return;
    onSendDanmaku(clean);
    setInlineDanmaku('');
  };

  const showBlockingOverlay = (!hasStarted && status !== 'playing') || (!isLive && status === 'offline');
  const progressPct = mode === 'from-start' && duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 100;
  const bufferedPct = mode === 'from-start' && duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 100;
  const canPiP = typeof document !== 'undefined' && Boolean(document.pictureInPictureEnabled);
  const showInlineDanmakuBar = Boolean(onSendDanmaku) && (webFullscreen || isOsFullscreen || !chatOpen);

  return (
    <div
      className={
        webFullscreen
          ? 'flex h-full w-full flex-col bg-black'
          : 'overflow-hidden rounded-2xl border border-zinc-800 bg-black shadow-2xl'
      }
    >
      {/* Interactive Video Stage (target of OS Fullscreen so danmaku & custom controls stay visible!) */}
      <div
        ref={stageRef}
        onMouseMove={scheduleHideControls}
        onMouseLeave={() => {
          if (!isPaused && !inlineInputFocused && !dmSettingsOpen && !rateMenuOpen) {
            setControlsVisible(false);
          }
        }}
        className={`group relative w-full select-none bg-black overflow-hidden ${
          webFullscreen || isOsFullscreen ? 'flex-1 min-h-0' : 'aspect-video'
        } ${!controlsVisible && !isPaused ? 'cursor-none' : ''}`}
      >
        <video
          ref={videoRef}
          playsInline
          autoPlay
          muted
          onClick={handleStageClick}
          className="h-full w-full object-contain"
        />

        {/* Track-Scheduled Floating Danmaku Layer */}
        {danmakuPrefs.enabled && (
          <div
            style={
              {
                '--dm-stage-w': `${stageWidth}px`,
                opacity: danmakuPrefs.opacity,
              } as React.CSSProperties
            }
            className={`pointer-events-none absolute inset-0 overflow-hidden ${
              isPaused ? 'danmaku-paused' : ''
            }`}
          >
            {danmakus.map((d) => (
              <div
                key={d.id}
                onAnimationEnd={() => removeBubble(d.id)}
                style={{
                  top: `${d.topPct}%`,
                  animationDuration: `${d.durationSec}s`,
                }}
                className={`danmaku-item font-semibold tracking-wide text-white ${SIZE_CLASS[danmakuPrefs.size]} ${
                  d.isSelf
                    ? 'rounded-full border border-indigo-400/80 bg-black/40 px-2.5 py-0.5 text-indigo-100'
                    : ''
                }`}
              >
                {d.text}
              </div>
            ))}
          </div>
        )}

        {/* Prominent One-Click Unmute Pill for Autoplay Muted State */}
        {!showBlockingOverlay && isMuted && !isPaused && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              toggleMute();
            }}
            className="absolute left-4 top-4 z-20 flex items-center gap-1.5 rounded-full border border-white/20 bg-zinc-950/80 px-3.5 py-1.5 text-xs font-medium text-white shadow-lg backdrop-blur hover:bg-indigo-600/90 hover:border-indigo-400/50 transition-colors cursor-pointer"
          >
            <VolumeX className="h-3.5 w-3.5 text-amber-300" />
            已静音 · 点击开启声音
          </button>
        )}

        {/* Center Play/Pause Flash Feedback */}
        {flashIcon && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-xs">
              {flashIcon === 'play' ? <Play className="h-7 w-7 fill-white" /> : <Pause className="h-7 w-7 fill-white" />}
            </div>
          </div>
        )}

        {/* Lightweight Non-Blocking Buffering Spinner */}
        {!showBlockingOverlay && isBuffering && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-black/20">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-zinc-950/75 text-white shadow-lg backdrop-blur-xs">
              <Loader2 className="h-6 w-6 animate-spin text-indigo-400" />
            </div>
          </div>
        )}

        {/* Custom Gradient Bottom Control Bar (Visible in Normal, Web Fullscreen, and OS Fullscreen) */}
        {!showBlockingOverlay && (
          <div
            onMouseEnter={() => setControlsHovered(true)}
            onMouseLeave={() => setControlsHovered(false)}
            onClick={(e) => e.stopPropagation()}
            className={`absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/90 via-black/60 to-transparent px-3 pb-2.5 pt-8 transition-opacity duration-200 ${
              controlsVisible || isPaused || dmSettingsOpen || rateMenuOpen || inlineInputFocused
                ? 'opacity-100'
                : 'pointer-events-none opacity-0'
            }`}
          >
            {/* Progress / Live Scrub Bar */}
            <div
              onClick={handleSeekBarClick}
              onMouseMove={handleSeekBarMove}
              onMouseLeave={() => setSeekHoverTime(null)}
              className={`group/seek relative mb-2.5 flex h-3 items-center ${
                mode === 'from-start' ? 'cursor-pointer' : 'cursor-default'
              }`}
            >
              {seekHoverTime && mode === 'from-start' && (
                <div
                  style={{ left: `${seekHoverTime.pct}%` }}
                  className="pointer-events-none absolute -top-7 -translate-x-1/2 rounded bg-zinc-950/90 px-1.5 py-0.5 font-mono text-[10px] text-white border border-zinc-700"
                >
                  {formatMediaTime(seekHoverTime.sec)}
                </div>
              )}
              <div className="relative h-1 w-full overflow-hidden rounded-full bg-white/20 transition-all group-hover/seek:h-1.5">
                <div
                  className="absolute inset-y-0 left-0 bg-white/35"
                  style={{ width: `${bufferedPct}%` }}
                />
                <div
                  className={`absolute inset-y-0 left-0 ${
                    mode === 'from-start' ? 'bg-sky-400' : 'bg-indigo-500'
                  }`}
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              {mode === 'from-start' && (
                <div
                  style={{ left: `${progressPct}%` }}
                  className="pointer-events-none absolute h-3 w-3 -translate-x-1/2 rounded-full bg-white opacity-0 shadow transition-opacity group-hover/seek:opacity-100"
                />
              )}
            </div>

            {/* Buttons Row */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-white">
              {/* Left: Play/Pause, Volume, Time */}
              <div className="flex items-center gap-2 sm:gap-3">
                <button
                  type="button"
                  onClick={togglePlay}
                  title={isPaused ? '播放 (Space)' : '暂停 (Space)'}
                  className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-white/15 transition-colors cursor-pointer"
                >
                  {isPaused ? (
                    <Play className="h-4 w-4 fill-white" />
                  ) : (
                    <Pause className="h-4 w-4 fill-white" />
                  )}
                </button>

                {/* Volume Control */}
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={toggleMute}
                    title={isMuted ? '取消静音 (M)' : '静音 (M)'}
                    className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-white/15 transition-colors cursor-pointer"
                  >
                    {isMuted ? (
                      <VolumeX className="h-4 w-4 text-amber-300" />
                    ) : (
                      <Volume2 className="h-4 w-4" />
                    )}
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={isMuted ? 0 : volume}
                    onChange={(e) => handleVolumeSlider(Number(e.target.value))}
                    aria-label="音量"
                    className="hidden sm:block h-1 w-16 accent-indigo-400 cursor-pointer"
                  />
                </div>

                {/* Live badge or DVR time */}
                {mode === 'live' ? (
                  <div className="flex items-center gap-1.5 text-[11px]">
                    <span className="inline-flex items-center gap-1 rounded bg-rose-500/20 border border-rose-500/40 px-1.5 py-0.5 font-semibold text-rose-300">
                      <span className="h-1.5 w-1.5 rounded-full bg-rose-400 animate-pulse" />
                      LIVE
                    </span>
                    {displayMediaTime !== null && (
                      <span className="hidden sm:inline font-mono text-zinc-200">
                        {formatMediaTime(displayMediaTime)}
                      </span>
                    )}
                  </div>
                ) : (
                  <span className="font-mono text-[11px] text-zinc-200">
                    {formatMediaTime(currentTime)}
                    {duration > 0 ? ` / ${formatMediaTime(duration)}` : ''}
                  </span>
                )}
              </div>

              {/* Center: Quick Danmaku Input (in Web Fullscreen / OS Fullscreen / Theater) */}
              {showInlineDanmakuBar && (
                <form
                  onSubmit={handleInlineDanmakuSubmit}
                  className="order-3 flex w-full items-center gap-1.5 sm:order-none sm:max-w-sm sm:flex-1"
                >
                  <input
                    value={inlineDanmaku}
                    onChange={(e) => setInlineDanmaku(e.target.value)}
                    onFocus={() => setInlineInputFocused(true)}
                    onBlur={() => setInlineInputFocused(false)}
                    maxLength={160}
                    placeholder="发一条弹幕..."
                    className="h-7 min-w-0 flex-1 rounded-full border border-white/20 bg-white/10 px-3 text-xs text-white placeholder-zinc-300/75 backdrop-blur focus:border-indigo-400 focus:bg-black/60 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={!inlineDanmaku.trim()}
                    className="flex h-7 items-center gap-1 rounded-full bg-indigo-600/90 px-2.5 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-40 cursor-pointer"
                  >
                    <Send className="h-3 w-3" />
                  </button>
                </form>
              )}

              {/* Right: Speed, Danmaku, Settings, Chat Drawer (WebFS), PiP, Web Fullscreen, OS Fullscreen */}
              <div className="flex items-center gap-1">
                {/* Playback Rate (From-Start DVR mode) */}
                {mode === 'from-start' && (
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => {
                        setRateMenuOpen((v) => !v);
                        setDmSettingsOpen(false);
                      }}
                      className="flex h-8 items-center rounded-lg px-2 font-mono text-[11px] text-zinc-200 hover:bg-white/15 cursor-pointer"
                    >
                      {playbackRate}x
                    </button>
                    {rateMenuOpen && (
                      <div className="absolute bottom-10 right-0 flex flex-col rounded-xl border border-zinc-700 bg-zinc-950/95 p-1 shadow-xl backdrop-blur">
                        {PLAYBACK_RATES.map((r) => (
                          <button
                            key={r}
                            type="button"
                            onClick={() => {
                              if (videoRef.current) videoRef.current.playbackRate = r;
                              setPlaybackRate(r);
                              setRateMenuOpen(false);
                            }}
                            className={`rounded-lg px-3 py-1 text-xs font-mono cursor-pointer ${
                              playbackRate === r
                                ? 'bg-indigo-600 text-white'
                                : 'text-zinc-300 hover:bg-zinc-800'
                            }`}
                          >
                            {r}x
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Danmaku Toggle */}
                <button
                  type="button"
                  onClick={() => setDanmakuPrefs((prev) => ({ ...prev, enabled: !prev.enabled }))}
                  title={danmakuPrefs.enabled ? '关闭弹幕 (D)' : '开启弹幕 (D)'}
                  className={`flex h-8 w-8 items-center justify-center rounded-lg hover:bg-white/15 transition-colors cursor-pointer ${
                    danmakuPrefs.enabled ? 'text-indigo-300' : 'text-zinc-400'
                  }`}
                >
                  {danmakuPrefs.enabled ? (
                    <MessageSquare className="h-4 w-4" />
                  ) : (
                    <MessageSquareOff className="h-4 w-4" />
                  )}
                </button>

                {/* Danmaku Settings Popover */}
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => {
                      setDmSettingsOpen((v) => !v);
                      setRateMenuOpen(false);
                    }}
                    title="弹幕显示设置"
                    className={`flex h-8 w-8 items-center justify-center rounded-lg hover:bg-white/15 transition-colors cursor-pointer ${
                      dmSettingsOpen ? 'bg-white/15 text-indigo-300' : 'text-zinc-300'
                    }`}
                  >
                    <SlidersHorizontal className="h-4 w-4" />
                  </button>

                  {dmSettingsOpen && (
                    <div className="absolute bottom-10 right-0 w-60 rounded-xl border border-zinc-700/90 bg-zinc-950/95 p-3 text-xs text-zinc-200 shadow-2xl backdrop-blur space-y-3">
                      <div className="flex items-center justify-between font-medium text-white">
                        <span>弹幕设置</span>
                        <button
                          type="button"
                          onClick={() => setDanmakuPrefs((p) => ({ ...p, enabled: !p.enabled }))}
                          className={`rounded-full px-2 py-0.5 text-[10px] cursor-pointer ${
                            danmakuPrefs.enabled
                              ? 'bg-indigo-600 text-white'
                              : 'bg-zinc-800 text-zinc-400'
                          }`}
                        >
                          {danmakuPrefs.enabled ? '已开启' : '已关闭'}
                        </button>
                      </div>

                      <div>
                        <div className="mb-1 flex justify-between text-[11px] text-zinc-400">
                          <span>透明度</span>
                          <span>{Math.round(danmakuPrefs.opacity * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min={0.4}
                          max={1}
                          step={0.05}
                          value={danmakuPrefs.opacity}
                          onChange={(e) =>
                            setDanmakuPrefs((p) => ({ ...p, opacity: Number(e.target.value) }))
                          }
                          className="h-1 w-full accent-indigo-500 cursor-pointer"
                        />
                      </div>

                      <div>
                        <div className="mb-1 text-[11px] text-zinc-400">字号</div>
                        <div className="grid grid-cols-3 gap-1">
                          {(
                            [
                              ['sm', '小'],
                              ['md', '中'],
                              ['lg', '大'],
                            ] as const
                          ).map(([val, label]) => (
                            <button
                              key={val}
                              type="button"
                              onClick={() => setDanmakuPrefs((p) => ({ ...p, size: val }))}
                              className={`rounded-lg py-1 text-[11px] cursor-pointer ${
                                danmakuPrefs.size === val
                                  ? 'bg-indigo-600 text-white'
                                  : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div>
                        <div className="mb-1 text-[11px] text-zinc-400">显示区域</div>
                        <div className="grid grid-cols-3 gap-1">
                          {(
                            [
                              ['half', '半屏'],
                              ['threeQuarter', '3/4屏'],
                              ['full', '全屏'],
                            ] as const
                          ).map(([val, label]) => (
                            <button
                              key={val}
                              type="button"
                              onClick={() => setDanmakuPrefs((p) => ({ ...p, area: val }))}
                              className={`rounded-lg py-1 text-[11px] cursor-pointer ${
                                danmakuPrefs.area === val
                                  ? 'bg-indigo-600 text-white'
                                  : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* Chat Sidebar Toggle inside Web Fullscreen (desktop side drawer) */}
                {webFullscreen && onToggleChat && (
                  <button
                    type="button"
                    onClick={onToggleChat}
                    title={chatOpen ? '收起聊天侧栏' : '展开聊天侧栏'}
                    className={`hidden lg:flex h-8 w-8 items-center justify-center rounded-lg hover:bg-white/15 transition-colors cursor-pointer ${
                      chatOpen ? 'text-indigo-300' : 'text-zinc-300'
                    }`}
                  >
                    <PanelRight className="h-4 w-4" />
                  </button>
                )}

                {/* Picture-in-Picture */}
                {canPiP && (
                  <button
                    type="button"
                    onClick={() => void togglePiP()}
                    title="画中画小窗"
                    className="hidden sm:flex h-8 w-8 items-center justify-center rounded-lg text-zinc-200 hover:bg-white/15 transition-colors cursor-pointer"
                  >
                    <PictureInPicture2 className="h-4 w-4" />
                  </button>
                )}

                {/* Web Fullscreen (网页全屏) */}
                {onToggleWebFullscreen && !isOsFullscreen && (
                  <button
                    type="button"
                    onClick={onToggleWebFullscreen}
                    title={webFullscreen ? '退出网页全屏 (W / Esc)' : '网页全屏 (W)'}
                    className={`flex h-8 items-center gap-1 rounded-lg px-2 text-[11px] font-medium hover:bg-white/15 transition-colors cursor-pointer ${
                      webFullscreen ? 'text-indigo-300 bg-white/10' : 'text-zinc-200'
                    }`}
                  >
                    {webFullscreen ? (
                      <Shrink className="h-4 w-4" />
                    ) : (
                      <Expand className="h-4 w-4" />
                    )}
                    <span className="hidden md:inline">
                      {webFullscreen ? '退出网页全屏' : '网页全屏'}
                    </span>
                  </button>
                )}

                {/* OS Fullscreen (系统全屏，含弹幕层) */}
                <button
                  type="button"
                  onClick={() => void toggleOsFullscreen()}
                  title={isOsFullscreen ? '退出全屏 (F)' : '系统全屏 (F)'}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-200 hover:bg-white/15 transition-colors cursor-pointer"
                >
                  {isOsFullscreen ? (
                    <Minimize2 className="h-4 w-4" />
                  ) : (
                    <Maximize2 className="h-4 w-4" />
                  )}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Full-Screen Initial / Room-Offline Overlay */}
        {showBlockingOverlay && (
          <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-zinc-950/85 p-6 text-center backdrop-blur-xs">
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

      {/* Live & From-Start Mode Strip (hidden in Web Fullscreen to give 100% viewport to video) */}
      {!webFullscreen && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/90 bg-zinc-900/90 px-4 py-2 text-xs">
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
                className="flex items-center gap-1 rounded border border-sky-500/30 bg-sky-500/15 px-2 py-0.5 text-sky-300"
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
          </div>
        </div>
      )}
    </div>
  );
}
