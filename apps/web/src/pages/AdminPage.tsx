import { useEffect, useMemo, useState } from 'react';
import {
  CalendarClock,
  Check,
  Clock,
  Copy,
  Film,
  KeyRound,
  Link2,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Server,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import { getEndpointConfig } from '../config';
import { AdminClient, discoverCluster, formatBytes, formatCountdown, formatScheduleTime } from '../lib/api';
import type { BackendNode, Channel, IngestJob, NodeStats, Schedule, VideoAsset } from '../types';

function toLocalDateTimeInput(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface AdminPageProps {
  onNavigate: (path: string) => void;
}

export function AdminPage({ onNavigate }: AdminPageProps) {
  const [token, setToken] = useState(() => {
    try {
      return sessionStorage.getItem('meshcinema_admin_token') || '';
    } catch {
      return '';
    }
  });
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [loginInput, setLoginInput] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [targetNodeUrl, setTargetNodeUrl] = useState(() => getEndpointConfig().fallbackBackendUrl);
  const [discoveredNodes, setDiscoveredNodes] = useState<BackendNode[]>([]);

  const [channels, setChannels] = useState<Channel[]>([]);
  const [assets, setAssets] = useState<VideoAsset[]>([]);
  const [jobs, setJobs] = useState<IngestJob[]>([]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [clusterInfo, setClusterInfo] = useState<{
    self: BackendNode['peers'][number];
    ffmpegAvailable: boolean;
    rtmpPort: number;
    srtPort: number;
    ingestHost: string;
    peers: BackendNode['peers'];
    stats: NodeStats;
  } | null>(null);

  const [selectedChannelId, setSelectedChannelId] = useState('cinema-1');
  const [newChName, setNewChName] = useState('');
  const [newChDesc, setNewChDesc] = useState('');

  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [loopVod, setLoopVod] = useState(true);
  const [switchAssetId, setSwitchAssetId] = useState('');
  const [transcodeVod, setTranscodeVod] = useState(false);
  const [transcodeLive, setTranscodeLive] = useState(false);
  const [peerUrlInput, setPeerUrlInput] = useState('');

  // Scheduled broadcast form state
  const [schedSourceType, setSchedSourceType] = useState<'vod_live' | 'rtmp' | 'srt'>('vod_live');
  const [schedAssetId, setSchedAssetId] = useState('');
  const [schedTitle, setSchedTitle] = useState('');
  const [schedStartInput, setSchedStartInput] = useState(() => toLocalDateTimeInput(Date.now() + 10 * 60_000));
  const [schedLoop, setSchedLoop] = useState(true);
  const [schedTranscode, setSchedTranscode] = useState(false);
  const [schedScope, setSchedScope] = useState<'channel' | 'all'>('channel');

  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const client = useMemo(() => new AdminClient(targetNodeUrl, token), [targetNodeUrl, token]);

  const isAuthError = (text: string) => /unauthorized|invalid admin token|\b401\b/i.test(text);

  const handleLogout = () => {
    try {
      sessionStorage.removeItem('meshcinema_admin_token');
    } catch {
      // ignore
    }
    setToken('');
    setAuthed(false);
    setNotice(null);
    setChannels([]);
    setAssets([]);
    setJobs([]);
    setSchedules([]);
    setClusterInfo(null);
    setDiscoveredNodes([]);
  };

  const flash = (type: 'ok' | 'err', text: string) => {
    if (type === 'err' && isAuthError(text)) {
      handleLogout();
      setLoginError('登录状态已失效，请重新登录');
      return;
    }
    setNotice({ type, text });
    setTimeout(() => setNotice((curr) => (curr?.text === text ? null : curr)), 5000);
  };

  // Verify a stored token once on mount so the panel only renders for a logged-in admin.
  useEffect(() => {
    let active = true;
    const verify = async () => {
      if (!token) {
        setAuthed(false);
        return;
      }
      try {
        await new AdminClient(targetNodeUrl, token).getCluster();
        if (active) setAuthed(true);
      } catch (err) {
        if (!active) return;
        const msg = (err as Error).message || '';
        if (isAuthError(msg)) {
          try {
            sessionStorage.removeItem('meshcinema_admin_token');
          } catch {
            // ignore
          }
          setToken('');
          setLoginError('登录已过期，请重新输入管理员令牌');
        } else {
          setLoginError(`无法连接后端节点: ${msg}`);
        }
        setAuthed(false);
      }
    };
    void verify();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = loginInput.trim();
    if (!value) {
      setLoginError('请输入管理员令牌');
      return;
    }
    setLoginBusy(true);
    setLoginError(null);
    try {
      await new AdminClient(targetNodeUrl, value).getCluster();
      setToken(value);
      try {
        sessionStorage.setItem('meshcinema_admin_token', value);
      } catch {
        // ignore
      }
      setLoginInput('');
      setNotice(null);
      setAuthed(true);
    } catch (err) {
      const msg = (err as Error).message || '';
      setLoginError(isAuthError(msg) ? '令牌不正确，请重试' : `无法连接后端节点: ${msg}`);
    } finally {
      setLoginBusy(false);
    }
  };

  const refreshAll = async () => {
    setLoading(true);
    try {
      const cluster = await discoverCluster();
      setDiscoveredNodes(cluster.nodes);
    } catch {
      // ignore
    }

    try {
      const [cl, chRes, assetRes, schedRes] = await Promise.all([
        client.getCluster(),
        client.listChannels(),
        client.listAssets(),
        client.listSchedules().catch(() => ({ schedules: [] as Schedule[], serverNow: Date.now() })),
      ]);
      setClusterInfo({
        self: cl.self,
        ffmpegAvailable: cl.ffmpegAvailable,
        rtmpPort: cl.rtmpPort,
        srtPort: cl.srtPort,
        ingestHost: cl.ingestHost || '',
        peers: cl.peers,
        stats: cl.stats,
      });
      setJobs(cl.jobs || []);
      setChannels(chRes.channels || []);
      setAssets(assetRes.assets || []);
      setSchedules(schedRes.schedules || []);
      if (chRes.channels.length > 0 && !chRes.channels.some((c) => c.id === selectedChannelId)) {
        setSelectedChannelId(chRes.channels[0].id);
      }
    } catch (err) {
      flash('err', `连接管理节点失败: ${(err as Error).message}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (authed) void refreshAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, authed]);

  // 1s ticker for schedule countdowns
  useEffect(() => {
    if (!authed) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [authed]);

  // Periodically sync when there are pending schedules so triggered status reflects automatically
  const hasPendingSchedules = schedules.some((s) => s.status === 'pending');
  useEffect(() => {
    if (!authed || !hasPendingSchedules) return;
    const t = window.setInterval(() => {
      void refreshAll();
    }, 10_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authed, hasPendingSchedules, client]);

  const handleCreateChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newChName.trim()) return;
    try {
      const created = await client.createChannel({ name: newChName, description: newChDesc });
      setNewChName('');
      setNewChDesc('');
      setSelectedChannelId(created.id);
      flash('ok', `已创建放映厅「${created.name}」并同步至后端 P2P 集群`);
      await refreshAll();
    } catch (err) {
      flash('err', (err as Error).message);
    }
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadProgress(0);
    try {
      const uploaded = await client.uploadAsset(file, setUploadProgress);
      flash('ok', `影片「${uploaded.originalName}」上传完成 (${formatBytes(uploaded.size)})`);
      await refreshAll();
    } catch (err) {
      flash('err', `上传失败: ${(err as Error).message}`);
    } finally {
      setUploadProgress(null);
      e.target.value = '';
    }
  };

  const handleStartVOD = async (assetId: string) => {
    if (!selectedChannelId) return;
    try {
      await client.startVODLive(selectedChannelId, {
        assetId,
        loop: loopVod,
        transcode: transcodeVod,
      });
      flash('ok', `频道 ${selectedChannelId} 已开始 VOD 实时直播并向 P2P 集群分发`);
      await refreshAll();
    } catch (err) {
      flash('err', (err as Error).message);
    }
  };

  const handleStartRTMP = async () => {
    if (!selectedChannelId) return;
    try {
      await client.startRTMPListen(selectedChannelId, { transcode: transcodeLive });
      flash('ok', `已开启 RTMP 推流监听（频道 ${selectedChannelId}），请用 OBS 开始推流`);
      await refreshAll();
    } catch (err) {
      flash('err', (err as Error).message);
    }
  };

  const handleStartSRT = async () => {
    if (!selectedChannelId) return;
    try {
      await client.startSRTListen(selectedChannelId, { transcode: transcodeLive });
      flash('ok', `已开启 SRT 推流监听（频道 ${selectedChannelId}）`);
      await refreshAll();
    } catch (err) {
      flash('err', (err as Error).message);
    }
  };

  const handleStopChannel = async (chId: string) => {
    try {
      await client.stopChannel(chId);
      flash('ok', `已停止频道 ${chId} 的直播`);
      await refreshAll();
    } catch (err) {
      flash('err', (err as Error).message);
    }
  };

  const handleConnectPeer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!peerUrlInput.trim()) return;
    try {
      await client.connectPeer(peerUrlInput.trim());
      setPeerUrlInput('');
      flash('ok', '后端 P2P 节点握手成功，已加入分布式网状集群');
      await refreshAll();
    } catch (err) {
      flash('err', (err as Error).message);
    }
  };

  const copyText = (key: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1500);
  };

  const selectedChannel = channels.find((c) => c.id === selectedChannelId) || null;

  // Room master switch: keep the asset picker aligned with the channel's current source.
  useEffect(() => {
    if (switchAssetId && assets.some((a) => a.id === switchAssetId)) return;
    const cur = channels.find((c) => c.id === selectedChannelId)?.currentAssetId;
    setSwitchAssetId(cur || assets[0]?.id || '');
  }, [selectedChannelId, channels, assets, switchAssetId]);

  useEffect(() => {
    if (schedAssetId && assets.some((a) => a.id === schedAssetId)) return;
    setSchedAssetId(assets[0]?.id || '');
  }, [assets, schedAssetId]);

  const setQuickScheduleOffset = (minutes: number) => {
    setSchedStartInput(toLocalDateTimeInput(Date.now() + minutes * 60_000));
  };

  const setTonight20 = () => {
    const d = new Date();
    d.setHours(20, 0, 0, 0);
    if (d.getTime() <= Date.now() + 60_000) {
      d.setDate(d.getDate() + 1);
    }
    setSchedStartInput(toLocalDateTimeInput(d.getTime()));
  };

  const handleCreateSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedChannelId) return;
    const startAt = new Date(schedStartInput).getTime();
    if (!Number.isFinite(startAt) || startAt <= Date.now()) {
      flash('err', '请选择晚于当前时间的开播时间');
      return;
    }
    if (schedSourceType === 'vod_live' && !schedAssetId) {
      flash('err', '请先上传并选择要定时播放的影片');
      return;
    }
    try {
      await client.createSchedule({
        channelId: selectedChannelId,
        title: schedTitle.trim() || undefined,
        sourceType: schedSourceType,
        assetId: schedSourceType === 'vod_live' ? schedAssetId : undefined,
        loop: schedSourceType === 'vod_live' ? schedLoop : false,
        transcode: schedTranscode,
        startAt,
      });
      setSchedTitle('');
      flash('ok', `已为 #${selectedChannelId} 创建定时开播任务（${formatScheduleTime(startAt)}）`);
      await refreshAll();
    } catch (err) {
      flash('err', (err as Error).message);
    }
  };

  const handleDeleteSchedule = async (id: string) => {
    try {
      await client.deleteSchedule(id);
      flash('ok', '已取消 / 删除该定时开播任务');
      await refreshAll();
    } catch (err) {
      flash('err', (err as Error).message);
    }
  };

  const visibleSchedules =
    schedScope === 'channel'
      ? schedules.filter((s) => s.channelId === selectedChannelId)
      : schedules;

  const assetName = (id?: string) =>
    (id && assets.find((a) => a.id === id)?.originalName) || id || '';
  const sourceLabel: Record<string, string> = {
    idle: '空闲',
    vod_live: '影片直播 (VOD 循环)',
    rtmp: 'RTMP 推流',
    srt: 'SRT 推流',
    http_push: 'HTTP HLS 推流',
  };

  const hostName = (() => {
    try {
      return new URL(targetNodeUrl).hostname;
    } catch {
      return 'localhost';
    }
  })();

  // RTMP/SRT are raw TCP/UDP and cannot traverse Cloudflare Tunnel (HTTP only):
  // prefer the node's publicly reachable ingest host when it advertises one.
  const ingestHost = clusterInfo?.ingestHost || hostName;
  const rtmpServer = `rtmp://${ingestHost}:${clusterInfo?.rtmpPort ?? 1935}/live`;
  const srtPushUrl = `srt://${ingestHost}:${clusterInfo?.srtPort ?? 9000}?mode=caller&streamid=${selectedChannel?.streamKey || ''}`;
  const ffmpegHttpPushCmd = `ffmpeg -re -i movie.mp4 -c:v libx264 -preset veryfast -g 48 -c:a aac -f hls -hls_time 2 -hls_list_size 8 -method PUT -headers "X-Stream-Key: ${selectedChannel?.streamKey || 'YOUR_KEY'}\\r\\n" -hls_segment_filename "${targetNodeUrl.replace(/\/+$/, '')}/api/v1/ingest/${selectedChannelId}/segment/seg_%06d.ts" "${targetNodeUrl.replace(/\/+$/, '')}/api/v1/ingest/${selectedChannelId}/playlist"`;

  if (authed === null) {
    return (
      <div className="mx-auto flex min-h-[70vh] max-w-md items-center justify-center px-4">
        <div className="flex items-center gap-2 text-xs text-zinc-400">
          <RefreshCw className="h-4 w-4 animate-spin text-indigo-400" />
          正在验证管理权限…
        </div>
      </div>
    );
  }

  if (!authed) {
    return (
      <div className="mx-auto flex min-h-[75vh] max-w-md flex-col items-center justify-center px-4">
        <form
          onSubmit={handleLogin}
          className="w-full space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900/70 p-6 shadow-2xl"
        >
          <div className="flex flex-col items-center gap-2 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-300">
              <KeyRound className="h-5 w-5" />
            </div>
            <h1 className="text-lg font-bold text-white">管理后台登录</h1>
            <p className="text-xs text-zinc-400">登录后可查看并控制播控面板、影片库与 P2P 节点</p>
          </div>

          <div className="relative">
            <KeyRound className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-zinc-500" />
            <input
              type="password"
              autoFocus
              autoComplete="current-password"
              value={loginInput}
              onChange={(e) => {
                setLoginInput(e.target.value);
                if (loginError) setLoginError(null);
              }}
              placeholder="Admin Token"
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 pl-9 pr-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {loginError && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {loginError}
            </div>
          )}

          <button
            type="submit"
            disabled={loginBusy}
            className="w-full rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-60 cursor-pointer"
          >
            {loginBusy ? '验证中…' : '登录'}
          </button>

          <button
            type="button"
            onClick={() => onNavigate('/')}
            className="w-full rounded-xl bg-zinc-800 px-4 py-2 text-xs text-zinc-300 hover:bg-zinc-700 cursor-pointer"
          >
            返回放映大厅
          </button>

          <p className="break-all text-center text-[11px] text-zinc-500">管理节点：{targetNodeUrl}</p>
        </form>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 space-y-6">
      {/* Header + Auth Bar */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-white">播控管理后台 · Origin & P2P Cluster</h1>
            <p className="text-xs text-zinc-400">
              提前上传影片定时/循环直播、开启 RTMP/SRT/HTTP 流式推流接入、管理分布式后端 P2P 节点网
            </p>
          </div>
          <button
            onClick={() => void refreshAll()}
            className="flex items-center gap-1.5 rounded-xl bg-zinc-800 px-3.5 py-2 text-xs font-medium text-white hover:bg-zinc-700 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新节点数据
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs text-zinc-400">目标管理后端节点 (Origin / Hybrid)</label>
            <div className="flex gap-2">
              <input
                value={targetNodeUrl}
                onChange={(e) => setTargetNodeUrl(e.target.value)}
                className="flex-1 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                placeholder="http://localhost:8080"
              />
              {discoveredNodes.length > 0 && (
                <select
                  value={targetNodeUrl}
                  onChange={(e) => setTargetNodeUrl(e.target.value)}
                  className="rounded-xl border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-200"
                >
                  {discoveredNodes.map((n) => (
                    <option key={n.nodeId} value={n.publicUrl}>
                      {n.nodeId} ({n.role})
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs text-zinc-400">管理员会话</label>
            <div className="flex items-center gap-2">
              <span className="flex-1 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                已登录（令牌已校验）
              </span>
              <button
                type="button"
                onClick={handleLogout}
                className="rounded-xl bg-zinc-800 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-700 cursor-pointer"
              >
                退出登录
              </button>
            </div>
          </div>
        </div>

        {clusterInfo && !clusterInfo.ffmpegAvailable && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
            提示：当前后端节点未检测到本地 <code className="font-mono">ffmpeg</code>。你可以安装 FFmpeg（或使用仓库内自带 FFmpeg 的 Docker 镜像），
            或者直接用下方「HTTP HLS PUT 推流命令」从任意带 FFmpeg 的机器向本节点推送流式分片！
          </div>
        )}

        {notice && (
          <div
            className={`rounded-xl px-3.5 py-2.5 text-xs font-medium ${
              notice.type === 'ok'
                ? 'border border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border border-rose-500/30 bg-rose-500/10 text-rose-300'
            }`}
          >
            {notice.text}
          </div>
        )}
      </div>

      {/* 放映厅总控：一次操作影响整个放映厅（所有观众端 ~10s 内自动跟随） */}
      <section className="rounded-2xl border border-indigo-500/30 bg-indigo-500/[0.07] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
            <Radio className="h-4 w-4 text-indigo-400" />
            放映厅总控（全场生效）
          </h2>
          <span className="font-mono text-[11px] text-indigo-300">
            {selectedChannel ? `#${selectedChannel.id} · ${selectedChannel.name}` : `#${selectedChannelId}`}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-300">
          <span
            className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
              selectedChannel?.live
                ? 'border-rose-500/30 bg-rose-500/15 text-rose-300'
                : 'border-zinc-700 bg-zinc-800 text-zinc-400'
            }`}
          >
            {selectedChannel?.live ? '直播中' : '未开播'}
          </span>
          <span>当前源：{sourceLabel[selectedChannel?.sourceType || 'idle'] || selectedChannel?.sourceType}</span>
          {selectedChannel?.currentAssetId && (
            <span className="text-zinc-400">· 影片：{assetName(selectedChannel.currentAssetId)}</span>
          )}
          <span className="text-zinc-500">· 观众端约 10 秒内自动跟随，无需刷新</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!selectedChannel?.live}
            onClick={() => void handleStopChannel(selectedChannelId)}
            className="flex items-center gap-1.5 rounded-xl bg-rose-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
          >
            <Square className="h-3.5 w-3.5 fill-current" />
            停止整个放映厅播放
          </button>
          <button
            type="button"
            onClick={() => void handleStartRTMP()}
            className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs text-zinc-200 hover:bg-zinc-800 cursor-pointer"
          >
            <Server className="h-3.5 w-3.5" />
            切换为 RTMP 直播源
          </button>
          <button
            type="button"
            onClick={() => void handleStartSRT()}
            className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs text-zinc-200 hover:bg-zinc-800 cursor-pointer"
          >
            <Link2 className="h-3.5 w-3.5" />
            切换为 SRT 直播源
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-zinc-400">切换视频源：</span>
          <select
            value={switchAssetId}
            onChange={(e) => setSwitchAssetId(e.target.value)}
            className="min-w-[220px] flex-1 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
          >
            {assets.length === 0 && <option value="">暂无已上传影片</option>}
            {assets.map((a) => (
              <option key={a.id} value={a.id}>
                {a.originalName} ({formatBytes(a.size)})
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!switchAssetId}
            onClick={() => void handleStartVOD(switchAssetId)}
            className="flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
          >
            <Play className="h-3.5 w-3.5" />
            播放该影片（切换全场）
          </button>
        </div>
      </section>

      {/* Main Two-Column Admin Grid */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Channels + Live Protocol Ingest */}
        <div className="space-y-6 lg:col-span-5">
          {/* Channels */}
          <section className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4 space-y-4">
            <h2 className="text-sm font-semibold text-white flex items-center gap-2">
              <Radio className="h-4 w-4 text-indigo-400" />
              放映厅频道管理
            </h2>

            <form onSubmit={handleCreateChannel} className="space-y-2">
              <input
                value={newChName}
                onChange={(e) => setNewChName(e.target.value)}
                placeholder="新放映厅名称（如：周末科幻夜）"
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
              />
              <div className="flex gap-2">
                <input
                  value={newChDesc}
                  onChange={(e) => setNewChDesc(e.target.value)}
                  placeholder="频道简介（选填）"
                  className="flex-1 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                />
                <button
                  type="submit"
                  className="flex items-center gap-1 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-500 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                  新建
                </button>
              </div>
            </form>

            <div className="space-y-2">
              {channels.map((ch) => (
                <div
                  key={ch.id}
                  onClick={() => setSelectedChannelId(ch.id)}
                  className={`rounded-xl border p-3 transition-colors cursor-pointer ${
                    ch.id === selectedChannelId
                      ? 'border-indigo-500 bg-indigo-500/10'
                      : 'border-zinc-800 bg-zinc-950/60 hover:border-zinc-700'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-white">{ch.name}</span>
                        <span className="font-mono text-[11px] text-zinc-500">#{ch.id}</span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-zinc-400">
                        状态：{ch.live ? `直播中 (${ch.sourceType})` : '空闲'} · 源节点 {ch.originNodeId}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                      <button
                        onClick={() => onNavigate(`/watch/${ch.id}`)}
                        className="rounded-lg bg-zinc-800 px-2 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700 cursor-pointer"
                      >
                        观看
                      </button>
                      {ch.live && (
                        <button
                          onClick={() => void handleStopChannel(ch.id)}
                          className="flex items-center gap-1 rounded-lg bg-rose-600/20 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-600/30 cursor-pointer"
                        >
                          <Square className="h-3 w-3 fill-current" />
                          停播
                        </button>
                      )}
                      {ch.id !== 'cinema-1' && (
                        <button
                          onClick={async () => {
                            await client.deleteChannel(ch.id);
                            await refreshAll();
                          }}
                          className="rounded-lg p-1 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Live Stream Protocol Ingest (RTMP / SRT / HTTP PUT) */}
          <section className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">直播协议推流接入 (OBS / FFmpeg)</h2>
              <span className="font-mono text-[11px] text-indigo-300">目标: #{selectedChannelId}</span>
            </div>

            {clusterInfo && !clusterInfo.ingestHost && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-200">
                当前目标节点没有公网推流入口：Cloudflare Tunnel 只转发 HTTP(S)，RTMP / SRT 裸端口穿不过去。
                请在「节点配置」里切换到已开放推流端口的节点（如 node3）再启动监听；或直接用下面的
                <span className="font-semibold"> HTTP HLS PUT 推流命令</span>（走 HTTPS，任何节点都可用）。
              </div>
            )}

            <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={transcodeLive}
                onChange={(e) => setTranscodeLive(e.target.checked)}
                className="accent-indigo-500"
              />
              服务端重新转码 (关闭则直出 copy，CPU 占用极低)
            </label>

            <div className="flex gap-2">
              <button
                onClick={() => void handleStartRTMP()}
                className="flex-1 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-500 cursor-pointer"
              >
                启动 RTMP 监听
              </button>
              <button
                onClick={() => void handleStartSRT()}
                className="flex-1 rounded-xl bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-500 cursor-pointer"
              >
                启动 SRT 监听
              </button>
            </div>

            {selectedChannel && (
              <div className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-950/70 p-3 text-xs">
                <div>
                  <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                    <span>OBS RTMP 服务器地址</span>
                    <button
                      onClick={() => copyText('rtmp', rtmpServer)}
                      className="text-indigo-400 hover:text-indigo-300 flex items-center gap-1 cursor-pointer"
                    >
                      {copiedKey === 'rtmp' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      复制
                    </button>
                  </div>
                  <code className="block truncate rounded bg-zinc-900 px-2 py-1.5 font-mono text-[11px] text-zinc-200">
                    {rtmpServer}
                  </code>
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                    <span>推流码 (Stream Key)</span>
                    <button
                      onClick={() => copyText('key', selectedChannel.streamKey || '')}
                      className="text-indigo-400 hover:text-indigo-300 flex items-center gap-1 cursor-pointer"
                    >
                      {copiedKey === 'key' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      复制
                    </button>
                  </div>
                  <code className="block truncate rounded bg-zinc-900 px-2 py-1.5 font-mono text-[11px] text-amber-300">
                    {selectedChannel.streamKey || '—'}
                  </code>
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                    <span>SRT 推流地址</span>
                    <button
                      onClick={() => copyText('srt', srtPushUrl)}
                      className="text-indigo-400 hover:text-indigo-300 flex items-center gap-1 cursor-pointer"
                    >
                      {copiedKey === 'srt' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      复制
                    </button>
                  </div>
                  <code className="block truncate rounded bg-zinc-900 px-2 py-1.5 font-mono text-[11px] text-zinc-300">
                    {srtPushUrl}
                  </code>
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                    <span>HTTP HLS PUT 直接推流命令（无需服务端安装 FFmpeg）</span>
                    <button
                      onClick={() => copyText('http', ffmpegHttpPushCmd)}
                      className="text-indigo-400 hover:text-indigo-300 flex items-center gap-1 cursor-pointer"
                    >
                      {copiedKey === 'http' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      复制命令
                    </button>
                  </div>
                  <code className="block max-h-20 overflow-x-auto rounded bg-zinc-900 px-2 py-1.5 font-mono text-[10px] text-emerald-300">
                    {ffmpegHttpPushCmd}
                  </code>
                </div>
              </div>
            )}
          </section>
        </div>

        {/* Right: Video Library Upload & VOD-to-Live + Distributed Backend P2P Cluster */}
        <div className="space-y-6 lg:col-span-7">
          {/* Scheduled Broadcast / 定时开播排播 */}
          <section className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                <CalendarClock className="h-4 w-4 text-amber-400" />
                定时开播 / 节目排播
              </h2>
              <span className="font-mono text-[11px] text-indigo-300">目标: #{selectedChannelId}</span>
            </div>

            <form onSubmit={handleCreateSchedule} className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5">
              {/* Mode selector */}
              <div className="grid grid-cols-3 gap-1.5 rounded-xl bg-zinc-900 p-1 text-xs">
                {(
                  [
                    { key: 'vod_live', label: '定时播放影片' },
                    { key: 'rtmp', label: '定时接收 RTMP' },
                    { key: 'srt', label: '定时接收 SRT' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    onClick={() => setSchedSourceType(tab.key)}
                    className={`rounded-lg px-2.5 py-1.5 font-medium transition-colors cursor-pointer ${
                      schedSourceType === tab.key
                        ? 'bg-indigo-600 text-white'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">计划开播时间（本地时区）</label>
                  <input
                    type="datetime-local"
                    required
                    value={schedStartInput}
                    onChange={(e) => setSchedStartInput(e.target.value)}
                    className="w-full rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">场次标题（选填，展示在观众倒计时中）</label>
                  <input
                    value={schedTitle}
                    onChange={(e) => setSchedTitle(e.target.value)}
                    placeholder={schedSourceType === 'vod_live' ? '如：周五夜场 · 星际穿越' : '如：今晚游戏直播'}
                    className="w-full rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                  />
                </div>
              </div>

              {/* Quick time shortcuts */}
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="text-zinc-500">快捷设定：</span>
                {[
                  { label: '+1 分钟', mins: 1 },
                  { label: '+5 分钟', mins: 5 },
                  { label: '+30 分钟', mins: 30 },
                  { label: '+1 小时', mins: 60 },
                ].map((opt) => (
                  <button
                    key={opt.mins}
                    type="button"
                    onClick={() => setQuickScheduleOffset(opt.mins)}
                    className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-zinc-300 hover:bg-zinc-800 cursor-pointer"
                  >
                    {opt.label}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={setTonight20}
                  className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-zinc-300 hover:bg-zinc-800 cursor-pointer"
                >
                  今晚 20:00
                </button>
              </div>

              {schedSourceType === 'vod_live' ? (
                <div className="space-y-2">
                  <select
                    value={schedAssetId}
                    onChange={(e) => setSchedAssetId(e.target.value)}
                    className="w-full rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                  >
                    {assets.length === 0 && <option value="">请先在下方上传影片</option>}
                    {assets.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.originalName} ({formatBytes(a.size)})
                      </option>
                    ))}
                  </select>
                  <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-300">
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={schedLoop}
                        onChange={(e) => setSchedLoop(e.target.checked)}
                        className="accent-indigo-500"
                      />
                      循环轮播
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={schedTranscode}
                        onChange={(e) => setSchedTranscode(e.target.checked)}
                        className="accent-indigo-500"
                      />
                      强制转码 H.264/AAC
                    </label>
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <label className="flex items-center gap-1.5 text-xs text-zinc-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={schedTranscode}
                      onChange={(e) => setSchedTranscode(e.target.checked)}
                      className="accent-indigo-500"
                    />
                    服务端重新转码 (关闭则直出 copy，CPU 占用极低)
                  </label>
                  <p className="text-[11px] text-zinc-400">
                    到达指定时间后，节点将自动开启 {schedSourceType.toUpperCase()} 推流监听端口，届时使用左侧推流地址和推流码推流即可开播。
                  </p>
                </div>
              )}

              <button
                type="submit"
                disabled={schedSourceType === 'vod_live' && !schedAssetId}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
              >
                <Clock className="h-3.5 w-3.5" />
                添加到定时开播队列
              </button>
            </form>

            {/* Schedule Queue */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-400">
                  排播队列 ({visibleSchedules.length})
                </span>
                <div className="flex gap-1">
                  <button
                    type="button"
                    onClick={() => setSchedScope('channel')}
                    className={`rounded-md px-2 py-0.5 text-[11px] cursor-pointer ${
                      schedScope === 'channel' ? 'bg-zinc-800 text-white' : 'text-zinc-500 hover:text-zinc-300'
                    }`}
                  >
                    当前频道
                  </button>
                  <button
                    type="button"
                    onClick={() => setSchedScope('all')}
                    className={`rounded-md px-2 py-0.5 text-[11px] cursor-pointer ${
                      schedScope === 'all' ? 'bg-zinc-800 text-white' : 'text-zinc-500 hover:text-zinc-300'
                    }`}
                  >
                    全部频道
                  </button>
                </div>
              </div>

              {visibleSchedules.length === 0 ? (
                <div className="rounded-xl border border-dashed border-zinc-800 p-4 text-center text-xs text-zinc-500">
                  暂无定时开播任务。设定好时间后，即使关闭管理页面，后端节点也会准点自动开播。
                </div>
              ) : (
                <div className="divide-y divide-zinc-800/80 rounded-xl border border-zinc-800 bg-zinc-950/60">
                  {visibleSchedules.map((sc) => (
                    <div key={sc.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                              sc.status === 'pending'
                                ? 'border border-amber-500/30 bg-amber-500/15 text-amber-300'
                                : sc.status === 'triggered'
                                  ? 'border border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                                  : 'border border-rose-500/30 bg-rose-500/15 text-rose-300'
                            }`}
                          >
                            {sc.status === 'pending'
                              ? `倒计时 ${formatCountdown(sc.startAt, nowMs)}`
                              : sc.status === 'triggered'
                                ? '已自动开播'
                                : '触发失败'}
                          </span>
                          <span className="font-semibold text-white truncate">
                            {sc.title || (sc.sourceType === 'vod_live' ? sc.assetName || sc.assetId : `${sc.sourceType.toUpperCase()} 直播接入`)}
                          </span>
                          <span className="font-mono text-[11px] text-zinc-500">#{sc.channelId}</span>
                        </div>
                        <div className="text-[11px] text-zinc-400">
                          {formatScheduleTime(sc.startAt)} · {sourceLabel[sc.sourceType] || sc.sourceType}
                          {sc.sourceType === 'vod_live' && sc.assetName ? ` · ${sc.assetName}` : ''}
                        </div>
                        {sc.error && (
                          <div className="text-[11px] text-rose-400">{sc.error}</div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDeleteSchedule(sc.id)}
                        title={sc.status === 'pending' ? '取消定时任务' : '删除记录'}
                        className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* Upload Video & VOD-to-Live */}
          <section className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                <Film className="h-4 w-4 text-indigo-400" />
                预上传片库 · 实时转直播排播
              </h2>
              <label className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-500 cursor-pointer">
                <Upload className="h-3.5 w-3.5" />
                上传电影视频
                <input
                  type="file"
                  accept="video/*,.mkv,.ts,.mp4,.webm,.mov"
                  onChange={handleUpload}
                  className="hidden"
                />
              </label>
            </div>

            {uploadProgress !== null && (
              <div className="space-y-1">
                <div className="flex justify-between text-xs text-zinc-400">
                  <span>正在流式上传至后端节点...</span>
                  <span>{uploadProgress}%</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-800">
                  <div
                    className="h-full bg-indigo-500 transition-all"
                    style={{ width: `${uploadProgress}%` }}
                  />
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-300">
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={loopVod}
                  onChange={(e) => setLoopVod(e.target.checked)}
                  className="accent-indigo-500"
                />
                循环轮播
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={transcodeVod}
                  onChange={(e) => setTranscodeVod(e.target.checked)}
                  className="accent-indigo-500"
                />
                强制转码 H.264/AAC（兼容 MKV/HEVC）
              </label>
            </div>

            {assets.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-800 p-6 text-center text-xs text-zinc-500">
                暂无已上传影片，点击右上角「上传电影视频」即可存入当前源节点并随时以直播形式推送到 P2P 网络。
              </div>
            ) : (
              <div className="divide-y divide-zinc-800/80 rounded-xl border border-zinc-800 bg-zinc-950/60">
                {assets.map((a) => (
                  <div key={a.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-white">{a.originalName}</div>
                      <div className="text-[11px] text-zinc-500">
                        {formatBytes(a.size)} · ID: {a.id} · 节点: {a.nodeId}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => void handleStartVOD(a.id)}
                        className="flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 cursor-pointer"
                      >
                        <Play className="h-3 w-3 fill-current" />
                        在 #{selectedChannelId} 开播
                      </button>
                      <button
                        onClick={async () => {
                          await client.deleteAsset(a.id);
                          await refreshAll();
                        }}
                        className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Distributed Backend P2P Mesh Topology */}
          <section className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                <Server className="h-4 w-4 text-emerald-400" />
                分布式后端 P2P 节点网状态
              </h2>
              {clusterInfo && (
                <span className="font-mono text-[11px] text-zinc-400">
                  当前节点: {clusterInfo.self.nodeId} ({clusterInfo.self.role})
                </span>
              )}
            </div>

            {clusterInfo && (
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 text-xs">
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3">
                  <div className="text-zinc-400">源站产出</div>
                  <div className="mt-1 font-semibold text-white">
                    {formatBytes(clusterInfo.stats.originBytes)}
                  </div>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3">
                  <div className="text-zinc-400">后端 P2P 拉取</div>
                  <div className="mt-1 font-semibold text-emerald-300">
                    {formatBytes(clusterInfo.stats.p2pReceivedBytes)}
                  </div>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3">
                  <div className="text-zinc-400">后端 P2P 供源</div>
                  <div className="mt-1 font-semibold text-indigo-300">
                    {formatBytes(clusterInfo.stats.p2pSentBytes)}
                  </div>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3">
                  <div className="text-zinc-400">边缘缓存分片</div>
                  <div className="mt-1 font-semibold text-white">
                    {clusterInfo.stats.cachedSegments} 片
                  </div>
                </div>
              </div>
            )}

            {/* Manually connect a peer backend node */}
            <form onSubmit={handleConnectPeer} className="flex gap-2">
              <div className="relative flex-1">
                <Link2 className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-zinc-500" />
                <input
                  value={peerUrlInput}
                  onChange={(e) => setPeerUrlInput(e.target.value)}
                  placeholder="手动加入其他后端 P2P 节点 URL（如 http://localhost:8081）"
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 pl-9 pr-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <button
                type="submit"
                className="rounded-xl border border-zinc-700 bg-zinc-800 px-3.5 py-2 text-xs font-medium text-white hover:bg-zinc-700 cursor-pointer"
              >
                P2P 握手互联
              </button>
            </form>

            {/* Peer Table */}
            <div className="space-y-2">
              <div className="text-xs font-medium text-zinc-400">
                已互联的后端 P2P 邻居 ({clusterInfo?.peers.length ?? 0})
              </div>
              {!clusterInfo || clusterInfo.peers.length === 0 ? (
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/50 p-4 text-xs text-zinc-500">
                  当前仅单节点运行。启动更多节点并设置 <code className="font-mono">BOOTSTRAP_PEERS</code> 或在上方输入地址，即可自动组成分布式 P2P 后端网络。
                </div>
              ) : (
                <div className="divide-y divide-zinc-800 rounded-xl border border-zinc-800 bg-zinc-950/60 text-xs">
                  {clusterInfo.peers.map((p) => (
                    <div key={p.nodeId} className="flex items-center justify-between p-3">
                      <div>
                        <span className="font-mono font-semibold text-white">{p.nodeId}</span>
                        <span className="ml-2 rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] uppercase text-indigo-300">
                          {p.role}
                        </span>
                        <div className="text-[11px] text-zinc-500">{p.p2pUrl}</div>
                      </div>
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-300">
                        {p.latencyMs} ms
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Active Ingest Jobs */}
            {jobs.length > 0 && (
              <div className="space-y-1.5 border-t border-zinc-800 pt-3">
                <div className="text-xs font-medium text-zinc-400">运行中的推流 / 切片任务</div>
                {jobs.map((j) => (
                  <div
                    key={j.channelId}
                    className="flex items-center justify-between rounded-lg bg-zinc-950/80 px-3 py-2 text-xs"
                  >
                    <span className="text-zinc-200">
                      #{j.channelId} · {j.sourceType.toUpperCase()} ({j.inputUrl || j.assetId})
                    </span>
                    <span className="text-emerald-400">{j.running ? 'RUNNING' : 'STOPPED'}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
