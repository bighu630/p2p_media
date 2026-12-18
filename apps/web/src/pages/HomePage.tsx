import { useEffect, useState } from 'react';
import { Clock, Film, Globe, Network, Play, Radio, RefreshCw, Server, Shield } from 'lucide-react';
import { discoverCluster, formatBytes, formatCountdown, formatScheduleTime, type ChannelsDiscoveryResult } from '../lib/api';

interface HomePageProps {
  onNavigate: (path: string) => void;
}

export function HomePage({ onNavigate }: HomePageProps) {
  const [data, setData] = useState<ChannelsDiscoveryResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const load = async () => {
    setLoading(true);
    const res = await discoverCluster();
    setData(res);
    setLoading(false);
  };

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 8000);
    return () => clearInterval(timer);
  }, []);

  const hasScheduled = Boolean(data?.channels.some((c) => c.nextSchedule));
  useEffect(() => {
    if (!hasScheduled) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [hasScheduled]);

  const liveCount = data?.channels.filter((c) => c.live).length ?? 0;

  return (
    <div className="mx-auto max-w-7xl px-4 py-8 space-y-8">
      {/* Hero Banner */}
      <section className="relative overflow-hidden rounded-3xl border border-zinc-800 bg-gradient-to-br from-indigo-950/60 via-zinc-900 to-zinc-950 p-6 sm:p-10">
        <div className="max-w-2xl space-y-4">
          <div className="inline-flex items-center gap-2 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-3 py-1 text-xs font-medium text-indigo-300">
            <Network className="h-3.5 w-3.5" />
            分布式后端 P2P Mesh + Cloudflare Edge 信令 + 浏览器 WebRTC 互传
          </div>
          <h1 className="text-3xl font-bold tracking-tight text-white sm:text-4xl">
            和朋友一起同步看电影，越多人看越流畅
          </h1>
          <p className="text-sm leading-relaxed text-zinc-300">
            前端托管在 Cloudflare Pages / Workers，视频流由多台分布式 Go 媒体节点 P2P 互连中继，
            观众在浏览器内通过 WebRTC DataChannel 互相传输 HLS 视频分片，大幅降低源站带宽压力。
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <button
              onClick={() => onNavigate(`/watch/${data?.channels[0]?.id || 'cinema-1'}`)}
              className="flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 shadow-lg shadow-indigo-600/20 cursor-pointer"
            >
              <Play className="h-4 w-4 fill-current" />
              进入主放映厅
            </button>
            <button
              onClick={() => onNavigate('/admin')}
              className="flex items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-5 py-2.5 text-sm font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
            >
              <Shield className="h-4 w-4" />
              管理员开播 / 推流
            </button>
          </div>
        </div>
      </section>

      {/* Cluster Summary Bar */}
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
            <Radio className="h-5 w-5" />
          </div>
          <div>
            <div className="text-xs text-zinc-400">正在直播放映厅</div>
            <div className="text-xl font-bold text-white">
              {liveCount} / {data?.channels.length ?? 0}
            </div>
          </div>
        </div>

        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-400">
            <Server className="h-5 w-5" />
          </div>
          <div>
            <div className="text-xs text-zinc-400">分布式后端在线节点</div>
            <div className="text-xl font-bold text-white">{data?.nodes.length ?? 0} 台</div>
          </div>
        </div>

        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400">
            <Globe className="h-5 w-5" />
          </div>
          <div>
            <div className="text-xs text-zinc-400">服务发现来源</div>
            <div className="text-sm font-semibold text-white mt-0.5">
              {data?.source === 'signaling' ? 'Cloudflare Workers Registry' : '直连后端节点 (Fallback)'}
            </div>
          </div>
        </div>
      </section>

      {/* Channel List */}
      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-white flex items-center gap-2">
            <Film className="h-5 w-5 text-indigo-400" />
            放映厅列表
          </h2>
          <button
            onClick={() => void load()}
            className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新状态
          </button>
        </div>

        {!data || data.channels.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/40 p-10 text-center space-y-3">
            <p className="text-sm font-medium text-zinc-300">尚未发现可用的分布式后端节点或放映厅</p>
            <p className="text-xs text-zinc-500">
              请启动 Go 后端节点（默认端口 8080）与 Cloudflare Worker 信令服务（默认端口 8787），或在右上角「节点配置」填写线上地址。
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {data.channels.map((ch) => (
              <div
                key={ch.id}
                onClick={() => onNavigate(`/watch/${ch.id}`)}
                className="group flex flex-col justify-between rounded-2xl border border-zinc-800 bg-zinc-900/70 p-5 hover:border-indigo-500/50 hover:bg-zinc-900 transition-all cursor-pointer"
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs text-zinc-500">#{ch.id}</span>
                    {ch.live ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-500/15 px-2.5 py-0.5 text-xs font-medium text-rose-300 border border-rose-500/30">
                        <span className="h-1.5 w-1.5 rounded-full bg-rose-400 animate-pulse" />
                        直播中 · {ch.sourceType.toUpperCase()}
                      </span>
                    ) : ch.nextSchedule ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-300">
                        <Clock className="h-3 w-3" />
                        定时 {formatCountdown(ch.nextSchedule.startAt, nowMs)}
                      </span>
                    ) : (
                      <span className="rounded-full bg-zinc-800 px-2.5 py-0.5 text-xs text-zinc-400">
                        待开播
                      </span>
                    )}
                  </div>

                  <div>
                    <h3 className="text-base font-semibold text-white group-hover:text-indigo-300 transition-colors">
                      {ch.name}
                    </h3>
                    <p className="mt-1 line-clamp-2 text-xs text-zinc-400">
                      {ch.description || 'P2P 分布式同步直播放映厅'}
                    </p>
                  </div>

                  {ch.nextSchedule && (
                    <div className="rounded-xl border border-amber-500/20 bg-amber-500/[0.08] px-3 py-2 text-[11px] text-amber-200/90">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium">
                          预告：{ch.nextSchedule.title || ch.nextSchedule.assetName || `${ch.nextSchedule.sourceType.toUpperCase()} 直播`}
                        </span>
                        <span className="shrink-0 font-mono text-amber-300">
                          {formatScheduleTime(ch.nextSchedule.startAt)}
                        </span>
                      </div>
                    </div>
                  )}
                </div>

                <div className="mt-5 flex items-center justify-between border-t border-zinc-800/80 pt-3 text-xs">
                  <span className="text-zinc-500">源节点: {ch.originNodeId}</span>
                  <span className="font-medium text-indigo-400 group-hover:translate-x-0.5 transition-transform">
                    进入观影 →
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Backend P2P Cluster Topology Preview */}
      {data && data.nodes.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-zinc-300">分布式后端 P2P 节点群</h2>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            {data.nodes.map((node) => (
              <div
                key={node.nodeId}
                className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-4 text-xs space-y-2"
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono font-semibold text-white">{node.nodeId}</span>
                  <span className="rounded bg-zinc-800 px-2 py-0.5 text-[11px] uppercase text-indigo-300">
                    {node.role} · {node.region}
                  </span>
                </div>
                <div className="truncate text-zinc-400">{node.publicUrl}</div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-zinc-500 pt-1">
                  <span>后端 P2P 邻居: {node.peerCount}</span>
                  <span>缓存分片: {node.stats.cachedSegments}</span>
                  <span>P2P 分发: ↑{formatBytes(node.stats.p2pSentBytes)}</span>
                  <span>P2P 接收: ↓{formatBytes(node.stats.p2pReceivedBytes)}</span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
