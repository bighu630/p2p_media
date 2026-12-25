import { useEffect, useState } from 'react';
import { Film, Radio, Settings, Shield, X } from 'lucide-react';
import { getEndpointConfig, saveEndpointConfig } from '../config';

interface NavbarProps {
  currentPath: string;
  onNavigate: (path: string) => void;
}

type ProbeState = 'checking' | 'online' | 'offline';

function shortHost(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return u.host;
  } catch {
    return rawUrl;
  }
}

export function Navbar({ currentPath, onNavigate }: NavbarProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cfg, setCfg] = useState(() => getEndpointConfig());
  const [sigStatus, setSigStatus] = useState<ProbeState>('checking');
  const [backendStatus, setBackendStatus] = useState<ProbeState>('checking');
  const [backendNodeId, setBackendNodeId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const probe = async () => {
      const current = getEndpointConfig();
      const checkSignaling = fetch(`${current.signalingUrl}/health`, {
        signal: AbortSignal.timeout(3000),
      })
        .then((r) => (r.ok ? ('online' as const) : ('offline' as const)))
        .catch(() => 'offline' as const);

      const checkBackend = fetch(`${current.fallbackBackendUrl}/health`, {
        signal: AbortSignal.timeout(3000),
      })
        .then(async (r) => {
          if (!r.ok) return { state: 'offline' as const, nodeId: null };
          const data = (await r.json().catch(() => null)) as { nodeId?: string } | null;
          return { state: 'online' as const, nodeId: data?.nodeId ?? null };
        })
        .catch(() => ({ state: 'offline' as const, nodeId: null }));

      const [sig, back] = await Promise.all([checkSignaling, checkBackend]);
      if (!active) return;
      setSigStatus(sig);
      setBackendStatus(back.state);
      setBackendNodeId(back.nodeId);
    };

    void probe();
    const timer = window.setInterval(() => void probe(), 15_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  const handleSave = () => {
    saveEndpointConfig(cfg);
    setSettingsOpen(false);
    window.location.reload();
  };

  const dotClass = (state: ProbeState) =>
    state === 'online'
      ? 'bg-emerald-400'
      : state === 'offline'
        ? 'bg-rose-400'
        : 'bg-amber-400 animate-pulse';

  const currentCfg = getEndpointConfig();

  return (
    <>
      <header className="sticky top-0 z-40 border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2 sm:h-14 sm:flex-nowrap sm:gap-x-6 sm:py-0">
          <button
            onClick={() => onNavigate('/')}
            className="order-1 flex shrink-0 items-center gap-2 whitespace-nowrap text-[15px] font-semibold tracking-tight text-white hover:text-indigo-400 transition-colors cursor-pointer sm:text-base"
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-sm shadow-indigo-500/30">
              <Film className="h-4 w-4" />
            </span>
            <span className="whitespace-nowrap">MeshCinema</span>
            <span className="hidden sm:inline-block whitespace-nowrap rounded bg-indigo-500/15 px-1.5 py-0.5 text-[11px] font-medium text-indigo-300 border border-indigo-500/30">
              P2P Live
            </span>
          </button>

          <nav className="order-3 flex w-full items-center gap-1 sm:order-2 sm:w-auto">
            <button
              onClick={() => onNavigate('/')}
              className={`flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-medium transition-colors cursor-pointer sm:flex-none ${
                currentPath === '/' || currentPath.startsWith('/watch')
                  ? 'bg-zinc-800 text-white'
                  : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
              }`}
            >
              <Radio className="h-3.5 w-3.5 shrink-0" />
              放映大厅
            </button>
            <button
              onClick={() => onNavigate('/admin')}
              className={`flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-medium transition-colors cursor-pointer sm:flex-none ${
                currentPath.startsWith('/admin')
                  ? 'bg-zinc-800 text-white'
                  : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
              }`}
            >
              <Shield className="h-3.5 w-3.5 shrink-0" />
              管理后台
            </button>
          </nav>

          <div className="order-2 ml-auto flex shrink-0 items-center gap-2 sm:order-3">
            <button
              onClick={() => {
                setCfg(getEndpointConfig());
                setSettingsOpen(true);
              }}
              title={`信令端点: ${currentCfg.signalingUrl}\n后端端点: ${currentCfg.fallbackBackendUrl}`}
              className="hidden md:flex items-center gap-2.5 whitespace-nowrap rounded-lg border border-zinc-800/90 bg-zinc-900/80 px-2.5 py-1 text-[11px] text-zinc-300 hover:border-zinc-700 transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-1.5">
                <span className={`h-1.5 w-1.5 rounded-full ${dotClass(sigStatus)}`} />
                <span className="text-zinc-500">信令</span>
                <span className="font-mono text-zinc-200">{shortHost(currentCfg.signalingUrl)}</span>
              </span>
              <span className="text-zinc-700">|</span>
              <span className="flex items-center gap-1.5">
                <span className={`h-1.5 w-1.5 rounded-full ${dotClass(backendStatus)}`} />
                <span className="text-zinc-500">后端</span>
                <span className="font-mono text-zinc-200">
                  {backendNodeId ? `${backendNodeId}@` : ''}
                  {shortHost(currentCfg.fallbackBackendUrl)}
                </span>
              </span>
            </button>

            <button
              onClick={() => {
                setCfg(getEndpointConfig());
                setSettingsOpen(true);
              }}
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:border-zinc-700 hover:text-white transition-colors cursor-pointer"
            >
              <Settings className="h-3.5 w-3.5 shrink-0" />
              节点配置
            </button>
          </div>
        </div>
      </header>

      {settingsOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl">
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-base font-semibold text-white">Cloudflare 信令与后端节点设置</h3>
              <button
                onClick={() => setSettingsOpen(false)}
                className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4">
              <div>
                <label className="mb-1 block text-xs font-medium text-zinc-400">
                  Cloudflare Workers 信令 / 注册中心地址
                </label>
                <input
                  type="url"
                  value={cfg.signalingUrl}
                  onChange={(e) => setCfg({ ...cfg, signalingUrl: e.target.value })}
                  placeholder="https://p2p-media-signaling.your-domain.workers.dev"
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-zinc-400">
                  备用分布式媒体后端节点地址 (Fallback Edge)
                </label>
                <input
                  type="url"
                  value={cfg.fallbackBackendUrl}
                  onChange={(e) => setCfg({ ...cfg, fallbackBackendUrl: e.target.value })}
                  placeholder="http://localhost:8080"
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <p className="text-xs text-zinc-500">
                前端页面托管在 Cloudflare Pages，通过 Workers Durable Objects 进行 WebRTC 信令交换和节点发现，媒体流由后端 Go 节点 P2P 集群与观众浏览器 Mesh 联合分发。
              </p>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  onClick={() => setSettingsOpen(false)}
                  className="rounded-lg border border-zinc-700 px-4 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800 cursor-pointer"
                >
                  取消
                </button>
                <button
                  onClick={handleSave}
                  className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500 cursor-pointer"
                >
                  保存并刷新
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
