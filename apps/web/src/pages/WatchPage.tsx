import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, Clock, Copy, PanelRightClose, PanelRightOpen } from 'lucide-react';
import { discoverCluster, formatScheduleTime } from '../lib/api';
import { getEndpointConfig } from '../config';
import { P2PEngine } from '../p2p/p2pEngine';
import type { Channel, ChatMessage, LocalP2PStats } from '../types';
import { VideoPlayer } from '../components/VideoPlayer';
import { P2PStatsPanel } from '../components/P2PStatsPanel';
import { ChatPanel } from '../components/ChatPanel';

const CHAT_WIDTH_KEY = 'meshcinema_chat_width_v1';
const DEFAULT_CHAT_WIDTH = 360;
const MIN_CHAT_WIDTH = 280;
const MAX_CHAT_WIDTH = 520;

interface WatchPageProps {
  channelId: string;
  onNavigate: (path: string) => void;
}

function loadChatWidth(): number {
  try {
    const raw = Number(localStorage.getItem(CHAT_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= MIN_CHAT_WIDTH && raw <= MAX_CHAT_WIDTH) {
      return raw;
    }
  } catch {
    // ignore
  }
  return DEFAULT_CHAT_WIDTH;
}

export function WatchPage({ channelId, onNavigate }: WatchPageProps) {
  const [channel, setChannel] = useState<Channel | null>(null);
  const [edgeNodes, setEdgeNodes] = useState<string[]>([getEndpointConfig().fallbackBackendUrl]);
  const [engine, setEngine] = useState<P2PEngine | null>(null);
  const [p2pStats, setP2PStats] = useState<LocalP2PStats | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [latestDanmaku, setLatestDanmaku] = useState<ChatMessage | null>(null);
  const [copied, setCopied] = useState(false);

  // Fluid cinema layout states
  const [webFullscreen, setWebFullscreen] = useState(false);
  const [chatOpen, setChatOpen] = useState(true);
  const [chatWidth, setChatWidth] = useState<number>(loadChatWidth);
  const [isDraggingSplitter, setIsDraggingSplitter] = useState(false);
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );

  const currentMediaTimeRef = useRef<number | undefined>(undefined);
  const dragStartXRef = useRef(0);
  const dragStartWidthRef = useRef(DEFAULT_CHAT_WIDTH);

  const [nickname, setNickname] = useState(() => {
    try {
      return (
        localStorage.getItem('meshcinema_nickname') ||
        `影迷-${Math.floor(1000 + Math.random() * 9000)}`
      );
    } catch {
      return '影迷';
    }
  });

  // Track responsive lg breakpoint for desktop chat width & splitter
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = () => setIsDesktop(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Lock page scroll cleanly while in Web Fullscreen
  useEffect(() => {
    if (!webFullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [webFullscreen]);

  // Persist user's dragged chat width
  useEffect(() => {
    try {
      localStorage.setItem(CHAT_WIDTH_KEY, String(chatWidth));
    } catch {
      // ignore
    }
  }, [chatWidth]);

  // Handle mouse drag for resizing the desktop chat sidebar
  useEffect(() => {
    if (!isDraggingSplitter) return;
    const onMove = (e: MouseEvent) => {
      const deltaX = dragStartXRef.current - e.clientX;
      const next = Math.max(MIN_CHAT_WIDTH, Math.min(MAX_CHAT_WIDTH, dragStartWidthRef.current + deltaX));
      setChatWidth(Math.round(next));
    };
    const onUp = () => setIsDraggingSplitter(false);

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [isDraggingSplitter]);

  const nextSchedStartRef = useRef<number | null>(null);
  nextSchedStartRef.current = channel?.nextSchedule?.startAt ?? null;

  useEffect(() => {
    let active = true;
    let timerId = 0;

    const syncCluster = async () => {
      const res = await discoverCluster();
      if (!active) return;
      const found = res.channels.find((c) => c.id === channelId) || null;
      setChannel(found);
      if (res.edgeNodes.length > 0) {
        const next = Array.from(new Set(res.edgeNodes));
        setEdgeNodes((prev) => (prev.join(',') === next.join(',') ? prev : next));
      }

      const upcomingAt = found?.nextSchedule?.startAt ?? nextSchedStartRef.current;
      const nearTrigger =
        upcomingAt !== null &&
        upcomingAt - Date.now() <= 15_000 &&
        upcomingAt - Date.now() >= -30_000;
      const delayMs = nearTrigger && !found?.live ? 2000 : 10_000;
      if (active) {
        timerId = window.setTimeout(() => void syncCluster(), delayMs);
      }
    };

    void syncCluster();
    return () => {
      active = false;
      window.clearTimeout(timerId);
    };
  }, [channelId]);

  useEffect(() => {
    const p2p = new P2PEngine(channelId, nickname, {
      onStats: (st) => setP2PStats(st),
      onChat: (all, incoming) => {
        setChatMessages(all);
        if (incoming) setLatestDanmaku(incoming);
      },
    });
    p2p.start();
    setEngine(p2p);
    setP2PStats(p2p.getStats());

    return () => {
      p2p.destroy();
      setEngine(null);
    };
  }, [channelId]);

  const handleNicknameChange = (nextName: string) => {
    const clean = nextName.trim() || nickname;
    setNickname(clean);
    try {
      localStorage.setItem('meshcinema_nickname', clean);
    } catch {
      // ignore
    }
    engine?.setNickname(clean);
  };

  const handleSendChat = (text: string, danmaku: boolean) => {
    engine?.sendChat(text, danmaku, channel?.startedAt, currentMediaTimeRef.current);
  };

  const copyShareUrl = () => {
    void navigator.clipboard.writeText(window.location.href);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const startSplitterDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    dragStartXRef.current = e.clientX;
    dragStartWidthRef.current = chatWidth;
    setIsDraggingSplitter(true);
  };

  return (
    <div className="mx-auto max-w-[1600px] px-4 py-4 space-y-4">
      {/* Room Header (hidden while in Web Fullscreen) */}
      {!webFullscreen && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={() => onNavigate('/')}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800 hover:text-white cursor-pointer"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="truncate text-lg font-bold text-white">
                  {channel?.name || `放映厅 #${channelId}`}
                </h1>
                {channel?.live && (
                  <span className="rounded-full border border-rose-500/30 bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-300">
                    LIVE
                  </span>
                )}
                {channel?.nextSchedule && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300">
                    <Clock className="h-3 w-3" />
                    定时 {formatScheduleTime(channel.nextSchedule.startAt)}
                  </span>
                )}
              </div>
              <p className="truncate text-xs text-zinc-400">
                {channel?.description || '浏览器 WebRTC P2P 分片互传 + 分布式后端边缘节点联合分发'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setChatOpen((v) => !v)}
              className="flex items-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
            >
              {chatOpen ? (
                <>
                  <PanelRightClose className="h-3.5 w-3.5 text-zinc-400" />
                  收起聊天
                </>
              ) : (
                <>
                  <PanelRightOpen className="h-3.5 w-3.5 text-indigo-400" />
                  展开聊天
                </>
              )}
            </button>

            <button
              onClick={copyShareUrl}
              className="flex items-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
            >
              {copied ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {copied ? '已复制观影链接' : '邀请好友一起看'}
            </button>
          </div>
        </div>
      )}

      {/* Main Cinema Stage + Fluid Resizable Chat Sidebar
          Note: VideoPlayer stays in the exact same tree slot when toggling webFullscreen so
          <video> and hls.js NEVER remount or interrupt playback! */}
      <div
        className={
          webFullscreen
            ? 'fixed inset-0 z-50 flex bg-black'
            : 'flex flex-col gap-4 lg:flex-row lg:items-start lg:gap-0'
        }
      >
        {/* Video Column */}
        <div
          className={
            webFullscreen
              ? 'flex h-full min-w-0 flex-1 flex-col'
              : 'min-w-0 flex-1 space-y-3'
          }
        >
          <VideoPlayer
            channelId={channelId}
            channelEpoch={channel?.startedAt}
            segmentDuration={channel?.segmentDuration}
            edgeNodes={edgeNodes}
            p2pEngine={engine}
            incomingDanmaku={latestDanmaku}
            isLive={Boolean(channel?.live)}
            nextSchedule={channel?.nextSchedule}
            onMediaTimeChange={(sec) => {
              currentMediaTimeRef.current = sec;
            }}
            webFullscreen={webFullscreen}
            onToggleWebFullscreen={() => setWebFullscreen((v) => !v)}
            chatOpen={chatOpen}
            onToggleChat={() => setChatOpen((v) => !v)}
            onSendDanmaku={(text) => handleSendChat(text, true)}
          />
          {!webFullscreen && <P2PStatsPanel stats={p2pStats} />}
        </div>

        {/* Desktop Draggable Splitter between Video and Chat */}
        {!webFullscreen && chatOpen && isDesktop && (
          <div
            onMouseDown={startSplitterDrag}
            onDoubleClick={() => setChatWidth(DEFAULT_CHAT_WIDTH)}
            title="拖动调整聊天框宽度（双击重置）"
            className="group flex w-4 shrink-0 cursor-col-resize items-center justify-center self-stretch"
          >
            <div
              className={`h-16 w-1 rounded-full transition-colors ${
                isDraggingSplitter
                  ? 'bg-indigo-400'
                  : 'bg-zinc-800 group-hover:bg-indigo-500/80'
              }`}
            />
          </div>
        )}

        {/* Fluid Chat Panel (Sticky viewport height in normal mode, docked drawer in Web Fullscreen) */}
        {chatOpen && (
          <div
            style={
              isDesktop
                ? { width: webFullscreen ? 340 : chatWidth }
                : undefined
            }
            className={
              webFullscreen
                ? 'hidden h-full shrink-0 border-l border-zinc-800 bg-zinc-950 lg:block'
                : 'w-full shrink-0 lg:sticky lg:top-[68px] lg:h-[calc(100vh-88px)] lg:max-h-[820px] lg:min-h-[460px]'
            }
          >
            <ChatPanel
              messages={chatMessages}
              viewerCount={p2pStats?.viewerCount ?? 1}
              nickname={nickname}
              onNicknameChange={handleNicknameChange}
              onSend={handleSendChat}
              onCollapse={() => setChatOpen(false)}
              compact={webFullscreen}
            />
          </div>
        )}
      </div>
    </div>
  );
}
