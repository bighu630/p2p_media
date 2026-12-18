import Hls, {
  type HlsConfig,
  type Loader,
  type LoaderCallbacks,
  type LoaderConfiguration,
  type LoaderContext,
  type LoaderStats,
} from 'hls.js';
import type { P2PEngine } from './p2pEngine';

export interface P2PLoaderOptions {
  engine: P2PEngine;
  // Getter instead of a fixed array: the node list can change at runtime without
  // rebuilding the player (no stream restart, no lost buffer).
  getEdgeNodes: () => string[];
}

function isMediaSegmentUrl(url: string): boolean {
  const clean = url.split('?')[0].toLowerCase();
  return clean.endsWith('.ts') || clean.endsWith('.m4s') || clean.endsWith('.mp4');
}

function extractSegmentFilename(url: string): string {
  const clean = url.split('?')[0];
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function rewriteToEdge(originalUrl: string, edgeBaseUrl: string): string {
  try {
    const parsed = new URL(originalUrl);
    const base = edgeBaseUrl.replace(/\/+$/, '');
    return `${base}${parsed.pathname}${parsed.search}`;
  } catch {
    return originalUrl;
  }
}

// Multi-node pull tuning: segment fetches start on the primary node immediately and
// hedge to the next node after this delay so a slow node never blocks playback.
const HEDGE_DELAY_MS = 500;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Resolves with the first fulfilled promise; rejects once every task failed.
function firstSuccess<T>(tasks: Promise<T>[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let pending = tasks.length;
    if (pending === 0) {
      reject(new Error('no candidates'));
      return;
    }
    for (const task of tasks) {
      task.then(resolve, () => {
        pending -= 1;
        if (pending === 0) reject(new Error('all candidates failed'));
      });
    }
  });
}

export function createHlsP2PLoader(opts: P2PLoaderOptions) {
  const BaseLoader = Hls.DefaultConfig.loader;

  return class HlsP2PLoader implements Loader<LoaderContext> {
    private inner: Loader<LoaderContext>;
    private aborted = false;
    private abortController: AbortController | null = null;
    private segmentCounter = 0;
    public context: LoaderContext | null = null;
    public stats: LoaderStats;

    constructor(config: HlsConfig) {
      this.inner = new BaseLoader(config);
      this.stats = this.inner.stats;
    }

    destroy(): void {
      this.abort();
      this.inner.destroy();
    }

    abort(): void {
      this.aborted = true;
      this.abortController?.abort();
      this.inner.abort();
    }

    load(
      context: LoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<LoaderContext>
    ): void {
      this.context = context;
      this.aborted = false;

      if (!isMediaSegmentUrl(context.url)) {
        // Playlists (.m3u8) are always fetched over HTTP from active edge node (with failover)
        void this.loadPlaylistWithFailover(context, config, callbacks);
        return;
      }

      void this.loadSegmentP2PFirst(context, callbacks);
    }

    private async loadPlaylistWithFailover(
      context: LoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<LoaderContext>
    ): Promise<void> {
      const candidates = this.orderedEdges();
      const ctrl = new AbortController();
      this.abortController = ctrl;

      // Playlists are tiny: race every node at once and keep whichever answers first.
      const attempts = candidates.map(async (edge) => {
        const url = rewriteToEdge(context.url, edge);
        const resp = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const text = await resp.text();
        return { edge, url, resp, text };
      });

      try {
        const winner = await firstSuccess(attempts);
        ctrl.abort();
        if (this.aborted) return;
        opts.engine.setActiveEdgeNode(winner.edge);
        const now = performance.now();
        this.stats.loading = { start: now - 10, first: now - 5, end: now };
        this.stats.loaded = winner.text.length;
        this.stats.total = winner.text.length;
        callbacks.onSuccess({ url: winner.url, data: winner.text }, this.stats, context, winner.resp);
        return;
      } catch {
        // Every node failed — let hls.js manage retries with its default loader.
      }

      if (this.aborted) return;
      this.inner.load(context, config, callbacks);
    }

    private async loadSegmentP2PFirst(
      context: LoaderContext,
      callbacks: LoaderCallbacks<LoaderContext>
    ): Promise<void> {
      const startTime = performance.now();
      const filename = extractSegmentFilename(context.url);

      // 0. Instant hit from local LRU segment cache (populated by prefetcher or prior loads)
      const cached = opts.engine.getCachedSegment(filename);
      if (cached && cached.byteLength > 0) {
        const endTime = performance.now();
        this.stats.loading = { start: startTime, first: endTime, end: endTime };
        this.stats.loaded = cached.byteLength;
        this.stats.total = cached.byteLength;
        callbacks.onSuccess({ url: context.url, data: cached }, this.stats, context, null);
        return;
      }

      const fragSn = (context as unknown as { frag?: { sn?: number } }).frag?.sn;
      const seq = typeof fragSn === 'number' && Number.isFinite(fragSn) ? fragSn : this.segmentCounter++;

      const fetched = await opts.engine.dedupFetch(filename, async () => {
        if (this.aborted) return null;

        // 1. Try Browser-to-Browser WebRTC DataChannel P2P swarm first!
        try {
          const p2pData = await opts.engine.fetchSegmentFromPeers(filename, 2200);
          if (this.aborted) return null;
          if (p2pData && p2pData.byteLength > 0) {
            opts.engine.recordP2PDownload(filename, p2pData);
            return p2pData;
          }
        } catch {
          // Fall through to HTTP backend edge nodes
        }

        if (this.aborted) return null;

        // 2. Pull from every distributed backend node at once: the primary (round-robin
        // per segment so load spreads across nodes) starts immediately, other nodes are
        // hedged in parallel and whichever response lands first wins.
        const candidates = this.orderedEdges();
        const count = candidates.length;
        const offset = count > 1 ? Math.abs(seq) % count : 0;
        const rotated = [...candidates.slice(offset), ...candidates.slice(0, offset)];

        const ctrl = new AbortController();
        this.abortController = ctrl;

        const tryEdge = async (edge: string) => {
          const targetUrl = rewriteToEdge(context.url, edge);
          const resp = await fetch(targetUrl, { signal: ctrl.signal });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const buf = await resp.arrayBuffer();
          if (!buf.byteLength) throw new Error('empty segment');
          return { edge, targetUrl, resp, buf };
        };

        const attempts = rotated.map(async (edge, i) => {
          if (i > 0) await delay(HEDGE_DELAY_MS * i);
          if (this.aborted || ctrl.signal.aborted) throw new Error('aborted');
          return tryEdge(edge);
        });

        try {
          const winner = await firstSuccess(attempts);
          ctrl.abort(); // cancel slower hedged requests
          if (this.aborted) return null;

          opts.engine.setActiveEdgeNode(winner.edge);
          opts.engine.recordHttpDownload(filename, winner.buf);
          return winner.buf;
        } catch {
          return null;
        }
      });

      if (this.aborted) return;

      if (fetched && fetched.byteLength > 0) {
        const endTime = performance.now();
        this.stats.loading = { start: startTime, first: endTime, end: endTime };
        this.stats.loaded = fetched.byteLength;
        this.stats.total = fetched.byteLength;
        callbacks.onSuccess({ url: context.url, data: fetched }, this.stats, context, null);
        return;
      }

      callbacks.onError({ code: 503, text: 'All distributed backend edge nodes failed' }, context, null, this.stats);
    }

    private orderedEdges(): string[] {
      const all = Array.from(new Set(opts.getEdgeNodes().filter(Boolean)));
      return all.length > 0 ? all : [''];
    }
  };
}
