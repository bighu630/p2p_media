import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Clock, Copy, Check } from 'lucide-react';
import { discoverCluster, formatScheduleTime } from '../lib/api';
import { getEndpointConfig } from '../config';
import { P2PEngine } from '../p2p/p2pEngine';
import type { Channel, ChatMessage, LocalP2PStats } from '../types';
import { VideoPlayer } from '../components/VideoPlayer';
import { P2PStatsPanel } from '../components/P2PStatsPanel';
import { ChatPanel } from '../components/ChatPanel';

interface WatchPageProps {
  channelId: string;
  onNavigate: (path: string) => void;
}

export function WatchPage({ channelId, onNavigate }: WatchPageProps) {
  const [channel, setChannel] = useState<Channel | null>(null);
  const [edgeNodes, setEdgeNodes] = useState<string[]>([getEndpointConfig().fallbackBackendUrl]);
  const [engine, setEngine] = useState<P2PEngine | null>(null);
  const [p2pStats, setP2PStats] = useState<LocalP2PStats | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [latestDanmaku, setLatestDanmaku] = useState<ChatMessage | null>(null);
  const [copied, setCopied] = useState(false);

  const currentMediaTimeRef = useRef<number | undefined>(undefined);

  const [nickname, setNickname] = useState(() => {
    try {
      return localStorage.getItem('meshcinema_nickname') || `影迷-${Math.floor(1000 + Math.random() * 9000)}`;
    } catch {
      return '影迷';
    }
  });

  // Discover channel metadata and healthy distributed edge nodes.
  // Poll faster (every 2s) when a scheduled broadcast is within 15s of starting
  // so viewers pick up the live stream automatically right on cue.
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
        // Keep the list stable (deduped + sorted): a new array identity on every poll
        // is unnecessary churn; the player reads it through a ref and never restarts.
        const next = Array.from(new Set(res.edgeNodes)).sort();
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

  // Initialize Browser WebRTC DataChannel P2P Engine for this cinema room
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

  const copyShareUrl = () => {
    void navigator.clipboard.writeText(window.location.href);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 space-y-5">
      {/* Room Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button
            onClick={() => onNavigate('/')}
            className="flex h-9 w-9 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800 hover:text-white cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-lg font-bold text-white">{channel?.name || `放映厅 #${channelId}`}</h1>
              {channel?.live && (
                <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-300 border border-rose-500/30">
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
            <p className="text-xs text-zinc-400">
              {channel?.description || '浏览器 WebRTC P2P 分片互传 + 分布式后端边缘节点联合分发'}
            </p>
          </div>
        </div>

        <button
          onClick={copyShareUrl}
          className="flex items-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? '已复制观影链接' : '邀请好友一起看'}
        </button>
      </div>

      {/* Main Cinema Grid */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-8">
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
          />
          <P2PStatsPanel stats={p2pStats} />
        </div>

        <div className="lg:col-span-4">
          <ChatPanel
            messages={chatMessages}
            viewerCount={p2pStats?.viewerCount ?? 1}
            nickname={nickname}
            onNicknameChange={handleNicknameChange}
            onSend={(text, danmaku) =>
              engine?.sendChat(text, danmaku, channel?.startedAt, currentMediaTimeRef.current)
            }
          />
        </div>
      </div>
    </div>
  );
}
