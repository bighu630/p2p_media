import { useState } from 'react';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ChevronDown,
  ChevronUp,
  Link2,
  Network,
  Server,
  Share2,
  Users,
} from 'lucide-react';
import type { LocalP2PStats } from '../types';
import { formatBytes } from '../lib/api';

interface P2PStatsPanelProps {
  stats: LocalP2PStats | null;
}

export function P2PStatsPanel({ stats }: P2PStatsPanelProps) {
  const [expanded, setExpanded] = useState(false);

  if (!stats) {
    return (
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 px-4 py-3 text-xs text-zinc-500">
        正在初始化浏览器 WebRTC P2P Mesh...
      </div>
    );
  }

  const totalDown = stats.p2pDownloadedBytes + stats.httpDownloadedBytes;
  const p2pPct = totalDown > 0 ? Math.round((stats.p2pDownloadedBytes / totalDown) * 1000) / 10 : 0;
  const openPeers = stats.connectedPeers.filter((p) => p.state === 'open');

  return (
    <div className="rounded-2xl border border-zinc-800 bg-zinc-900/70 overflow-hidden">
      {/* Compact Always-Visible Summary Bar */}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 text-left hover:bg-zinc-800/40 transition-colors cursor-pointer"
      >
        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <span className="flex items-center gap-1.5 font-semibold text-white">
            <Network className="h-4 w-4 text-indigo-400" />
            P2P 网络
          </span>
          <span
            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
              stats.signalingConnected
                ? 'border border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                : 'border border-amber-500/30 bg-amber-500/15 text-amber-300'
            }`}
          >
            {stats.signalingConnected ? '已连信令' : '重连中'}
          </span>
          <span className="text-zinc-400">
            直连邻居 <strong className="text-sky-300">{openPeers.length}</strong> / {stats.viewerCount}
          </span>
          <span className="hidden sm:inline text-zinc-700">·</span>
          <span className="hidden sm:inline text-zinc-400">
            P2P <strong className="text-emerald-300">{formatBytes(stats.p2pDownloadedBytes)}</strong>
            {' / '}
            回源 <strong className="text-amber-300">{formatBytes(stats.httpDownloadedBytes)}</strong>
            {' / '}
            分享 <strong className="text-indigo-300">{formatBytes(stats.p2pUploadedBytes)}</strong>
          </span>
        </div>

        <div className="flex items-center gap-3 ml-auto">
          <div className="flex items-center gap-2">
            <div className="h-1.5 w-20 overflow-hidden rounded-full bg-zinc-800">
              <div
                className="h-full bg-gradient-to-r from-indigo-500 to-emerald-400 transition-all duration-500"
                style={{ width: `${Math.min(100, p2pPct)}%` }}
              />
            </div>
            <span className="font-mono text-xs font-semibold text-indigo-300">{p2pPct}% P2P</span>
          </div>
          <span className="flex items-center gap-0.5 text-[11px] text-zinc-400">
            {expanded ? (
              <>
                收起 <ChevronUp className="h-3.5 w-3.5" />
              </>
            ) : (
              <>
                详情 <ChevronDown className="h-3.5 w-3.5" />
              </>
            )}
          </span>
        </div>
      </button>

      {/* Expandable Detailed Telemetry */}
      {expanded && (
        <div className="border-t border-zinc-800/80 p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-400">
            <span>全房 P2P 占比 {stats.roomStats.p2pRatio}%</span>
            <span className="font-mono">PeerID: {stats.peerId}</span>
          </div>

          {/* Connected Endpoints Strip */}
          <div className="grid grid-cols-1 gap-2 rounded-xl border border-zinc-800/90 bg-zinc-950/60 p-3 text-[11px] sm:grid-cols-2">
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  stats.signalingConnected ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'
                }`}
              />
              <Link2 className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
              <span className="shrink-0 text-zinc-400">信令端点:</span>
              <span className="truncate font-mono text-zinc-200" title={stats.signalingEndpoint}>
                {stats.signalingEndpoint || '—'}
              </span>
            </div>

            <div className="flex items-center gap-2 min-w-0">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  stats.activeEdgeNode ? 'bg-indigo-400' : 'bg-zinc-600'
                }`}
              />
              <Server className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
              <span className="shrink-0 text-zinc-400">媒体边缘端点:</span>
              <span className="truncate font-mono text-zinc-200" title={stats.activeEdgeNode}>
                {stats.activeEdgeNode || '未选择'}
              </span>
            </div>
          </div>

          {/* Metric Tiles */}
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3">
              <div className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                <Share2 className="h-3.5 w-3.5 text-emerald-400" />
                P2P 下载
              </div>
              <div className="mt-1 text-base font-semibold text-white">
                {formatBytes(stats.p2pDownloadedBytes)}
              </div>
              <div className="text-[11px] text-zinc-500">{stats.p2pSegments} 分片</div>
            </div>

            <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3">
              <div className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                <ArrowDownToLine className="h-3.5 w-3.5 text-amber-400" />
                后端 HTTP 回源
              </div>
              <div className="mt-1 text-base font-semibold text-white">
                {formatBytes(stats.httpDownloadedBytes)}
              </div>
              <div className="text-[11px] text-zinc-500">{stats.httpSegments} 分片</div>
            </div>

            <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3">
              <div className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                <ArrowUpFromLine className="h-3.5 w-3.5 text-indigo-400" />
                分享给其他观众
              </div>
              <div className="mt-1 text-base font-semibold text-white">
                {formatBytes(stats.p2pUploadedBytes)}
              </div>
              <div className="text-[11px] text-zinc-500">本地缓存 {stats.cachedSegments} 片</div>
            </div>

            <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3">
              <div className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                <Users className="h-3.5 w-3.5 text-sky-400" />
                房间 P2P 群体
              </div>
              <div className="mt-1 text-base font-semibold text-white">
                {openPeers.length} / {stats.viewerCount} 人
              </div>
              <div className="text-[11px] text-zinc-500">
                全房 P2P 占比 {stats.roomStats.p2pRatio}%
              </div>
            </div>
          </div>

          {/* Connected Peers Chips */}
          <div className="flex flex-wrap items-center gap-2 border-t border-zinc-800/80 pt-3 text-xs">
            <span className="flex items-center gap-1 text-zinc-400">
              <Server className="h-3.5 w-3.5" />
              已直连 WebRTC 邻居:
            </span>
            {stats.connectedPeers.length === 0 ? (
              <span className="text-zinc-500">
                暂无其他观众直连（新打开一个标签页即可测试浏览器间 P2P 互传）
              </span>
            ) : (
              stats.connectedPeers.map((p) => (
                <span
                  key={p.peerId}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] ${
                    p.state === 'open'
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                      : 'border-zinc-700 bg-zinc-800 text-zinc-400'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      p.state === 'open' ? 'bg-emerald-400' : 'bg-amber-400'
                    }`}
                  />
                  {p.nickname} ({p.peerId.slice(-4)}) · 传出 {p.chunksShared} 块(64KB)
                </span>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
