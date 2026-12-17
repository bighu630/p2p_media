import { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { MessageSquare, Radio, RefreshCw, Server } from 'lucide-react';
import type { ChatMessage } from '../types';
import type { P2PEngine } from '../p2p/p2pEngine';
import { createHlsP2PLoader } from '../p2p/hlsP2pLoader';

interface DanmakuBubble {
  id: string;
  text: string;
  topPct: number;
}

interface VideoPlayerProps {
  channelId: string;
  edgeNodes: string[];
  activeEdgeNode: string;
  onSelectEdgeNode: (edgeUrl: string) => void;
  p2pEngine: P2PEngine | null;
  incomingDanmaku: ChatMessage | null;
  isLive: boolean;
}

export function VideoPlayer({
  channelId,
  edgeNodes,
  activeEdgeNode,
  onSelectEdgeNode,
  p2pEngine,
  incomingDanmaku,
  isLive,
}: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const activeEdgeRef = useRef(activeEdgeNode);
  activeEdgeRef.current = activeEdgeNode;

  const [status, setStatus] = useState<'loading' | 'playing' | 'offline'>('loading');
  const [liveLatency, setLiveLatency] = useState<number | null>(null);
  const [showDanmaku, setShowDanmaku] = useState(true);
  const [danmakus, setDanmakus] = useState<DanmakuBubble[]>([]);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Append incoming danmaku bubbles
  useEffect(() => {
    if (!incomingDanmaku || !incomingDanmaku.danmaku || !showDanmaku) return;
    const bubble: DanmakuBubble = {
      id: `${incomingDanmaku.id}-${Date.now()}`,
      text: `${incomingDanmaku.nickname}: ${incomingDanmaku.text}`,
      topPct: 8 + Math.floor(Math.random() * 68),
    };
    setDanmakus((prev) => [...prev.slice(-24), bubble]);
    const timer = window.setTimeout(() => {
      setDanmakus((prev) => prev.filter((b) => b.id !== bubble.id));
    }, 9500);
    return () => clearTimeout(timer);
  }, [incomingDanmaku, showDanmaku]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !p2pEngine || !activeEdgeNode) return;

    setStatus('loading');
    const streamUrl = `${activeEdgeNode.replace(/\/+$/, '')}/hls/${encodeURIComponent(channelId)}/index.m3u8`;
    p2pEngine.setActiveEdgeNode(activeEdgeNode);

    if (Hls.isSupported()) {
      const CustomLoader = createHlsP2PLoader({
        engine: p2pEngine,
        edgeNodes,
        getActiveEdgeNode: () => activeEdgeRef.current,
        onEdgeNodeSwitch: (newEdge) => onSelectEdgeNode(newEdge),
      });

      const hls = new Hls({
        lowLatencyMode: true,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 6,
        maxBufferLength: 16,
        backBufferLength: 12,
        loader: CustomLoader as unknown as typeof Hls.DefaultConfig.loader,
      });
      hlsRef.current = hls;

      hls.loadSource(streamUrl);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        setStatus('playing');
        void video.play().catch(() => {
          // Autoplay may be blocked until user clicks play
        });
      });

      hls.on(Hls.Events.FRAG_BUFFERED, () => {
        setStatus('playing');
        if (typeof hls.latency === 'number' && Number.isFinite(hls.latency)) {
          setLiveLatency(Math.round(hls.latency * 10) / 10);
        }
      });

      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (data.fatal) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            setStatus('offline');
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            setStatus('offline');
          }
        }
      });

      return () => {
        hls.destroy();
        hlsRef.current = null;
      };
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      // Safari native HLS fallback
      video.src = streamUrl;
      video.addEventListener('loadedmetadata', () => {
        setStatus('playing');
        void video.play().catch(() => {});
      });
    }
  }, [channelId, activeEdgeNode, edgeNodes.join(','), p2pEngine, reloadNonce]);

  const jumpToLiveEdge = () => {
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
                ? '正在连接分布式 P2P 直播流...'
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

      {/* Live Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800/90 bg-zinc-900/90 px-4 py-2.5 text-xs">
        <div className="flex items-center gap-3">
          <span className="flex items-center gap-1.5 font-medium text-emerald-400">
            <span className={`h-2 w-2 rounded-full ${status === 'playing' ? 'bg-emerald-400 animate-pulse' : 'bg-zinc-600'}`} />
            {status === 'playing' ? 'LIVE 同步中' : '等待信号'}
          </span>
          {liveLatency !== null && (
            <span className="rounded bg-zinc-800 px-2 py-0.5 text-zinc-300">
              延迟 {liveLatency}s
            </span>
          )}
          <button
            onClick={jumpToLiveEdge}
            className="rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-zinc-200 hover:bg-zinc-700 cursor-pointer"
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

        <div className="flex items-center gap-2">
          <Server className="h-3.5 w-3.5 text-zinc-400" />
          <span className="text-zinc-400">边缘回源节点:</span>
          <select
            value={activeEdgeNode}
            onChange={(e) => onSelectEdgeNode(e.target.value)}
            className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
          >
            {edgeNodes.map((url) => (
              <option key={url} value={url}>
                {url}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}
