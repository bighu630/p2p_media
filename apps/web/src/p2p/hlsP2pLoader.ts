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

// Hedge only when the primary node is genuinely slow (>1.5s), avoiding duplicate
// transfers and TCP/TLS resets on normal ~500KB-1MB movie segments.
const HEDGE_DELAY_MS = 1500;
const SEGMENT_TIMEOUT_MS = 12_000;
const PLAYLIST_TIMEOUT_MS = 6_000;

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
    private settled = false;
    private abortController: AbortController | null = null;
    private callbacks: LoaderCallbacks<LoaderContext> | null = null;
    private segmentCounter = 0;
    public context: LoaderContext | null = null;
    public stats: LoaderStats;

    constructor(config: HlsConfig) {
      this.inner = new BaseLoader(config);
      this.stats = this.inner.stats;
    }

    destroy(): void {
      this.abortInternal();
      this.callbacks = null;
      this.inner.destroy();
    }

    abort(): void {
      const wasSettled = this.settled;
      const ctx = this.context;
      const cbs = this.callbacks;
      this.abortInternal();
      // hls.js FragmentLoader wraps load() in a Promise that ONLY rejects on
      // onAbort/onError/onTimeout — skipping onAbort deadlocks the stream controller!
      if (!wasSettled && ctx && cbs?.onAbort) {
        this.settled = true;
        cbs.onAbort(this.stats, ctx, null);
      }
    }

    private abortInternal(): void {
      this.aborted = true;
      this.stats.aborted = true;
      this.abortController?.abort();
      this.abortController = null;
      this.inner.abort();
    }

    load(
      context: LoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<LoaderContext>
    ): void {
      this.context = context;
      this.callbacks = callbacks;
      this.aborted = false;
      this.settled = false;
      this.stats.aborted = false;

      if (!isMediaSegmentUrl(context.url)) {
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
      const timeoutId = window.setTimeout(() => ctrl.abort(), PLAYLIST_TIMEOUT_MS);

      const startTime = performance.now();
      const isDVR = context.url.includes('dvr.m3u8');
      const attempts = candidates.map(async (edge, i) => {
        // For larger DVR playlists, delay secondary nodes briefly so fast primary answers
        // without wasting bandwidth or tearing down sockets on every 2s refresh.
        if (isDVR && i > 0) await delay(400 * i);
        if (ctrl.signal.aborted) throw new Error('aborted');
        const url = rewriteToEdge(context.url, edge);
        const resp = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const text = await resp.text();
        return { edge, url, resp, text };
      });

      try {
        const winner = await firstSuccess(attempts);
        clearTimeout(timeoutId);
        ctrl.abort();
        if (this.aborted || this.settled) return;
        this.settled = true;
        opts.engine.setActiveEdgeNode(winner.edge);
        const endTime = Math.max(startTime + 1, performance.now());
        this.stats.loading = { start: startTime, first: endTime, end: endTime };
        this.stats.loaded = winner.text.length;
        this.stats.total = winner.text.length;
        callbacks.onSuccess({ url: winner.url, data: winner.text }, this.stats, context, winner.resp);
        return;
      } catch {
        clearTimeout(timeoutId);
      }

      if (this.aborted || this.settled) return;
      // Fallback to hls.js built-in loader so retry policies apply cleanly
      this.settled = true;
      this.inner.load(context, config, callbacks);
    }

    private async loadSegmentP2PFirst(
      context: LoaderContext,
      callbacks: LoaderCallbacks<LoaderContext>
    ): Promise<void> {
      const startTime = performance.now();
      const filename = extractSegmentFilename(context.url);

      // 0. Instant hit from local LRU segment cache (populated by prefetcher or prior loads).
      // Deliver via microtask so FragmentLoader.load() finishes setting up before resetLoader().
      const cached = opts.engine.getCachedSegment(filename);
      if (cached && cached.byteLength > 0) {
        queueMicrotask(() => {
          if (this.aborted || this.settled) return;
          this.settled = true;
          const endTime = Math.max(startTime + 1, performance.now());
          this.stats.loading = { start: startTime, first: endTime, end: endTime };
          this.stats.loaded = cached.byteLength;
          this.stats.total = cached.byteLength;
          callbacks.onSuccess({ url: context.url, data: cached }, this.stats, context, null);
        });
        return;
      }

      const fragSn = (context as unknown as { frag?: { sn?: number } }).frag?.sn;
      const seq = typeof fragSn === 'number' && Number.isFinite(fragSn) ? fragSn : this.segmentCounter++;

      opts.engine.beginForegroundLoad();
      let fetched: ArrayBuffer | null = null;
      try {
        fetched = await opts.engine.dedupFetch(filename, async () => {
          // 1. Try Browser-to-Browser WebRTC DataChannel P2P swarm first!
          try {
            const p2pData = await opts.engine.fetchSegmentFromPeers(filename, 2000);
            if (p2pData && p2pData.byteLength > 0) {
              opts.engine.recordP2PDownload(filename, p2pData);
              return p2pData;
            }
          } catch {
            // Fall through to HTTP backend edge nodes
          }

          // 2. Pull from distributed backend nodes with a hard per-attempt timeout.
          // Primary starts immediately (round-robin per segment); secondary hedges only
          // if the primary takes >1.5s, preventing socket pool exhaustion on large segments.
          const candidates = this.orderedEdges();
          const count = candidates.length;
          const offset = count > 1 ? Math.abs(seq) % count : 0;
          const rotated = [...candidates.slice(offset), ...candidates.slice(0, offset)];

          const ctrl = new AbortController();
          this.abortController = ctrl;
          const timeoutId = window.setTimeout(() => ctrl.abort(), SEGMENT_TIMEOUT_MS);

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
            if (ctrl.signal.aborted) throw new Error('aborted');
            return tryEdge(edge);
          });

          try {
            const winner = await firstSuccess(attempts);
            clearTimeout(timeoutId);
            ctrl.abort(); // cancel slower hedged requests
            opts.engine.setActiveEdgeNode(winner.edge);
            opts.engine.recordHttpDownload(filename, winner.buf);
            return winner.buf;
          } catch {
            clearTimeout(timeoutId);
            return null;
          }
        });
      } finally {
        opts.engine.endForegroundLoad();
      }

      if (this.aborted || this.settled) return;
      this.settled = true;

      if (fetched && fetched.byteLength > 0) {
        const endTime = Math.max(startTime + 1, performance.now());
        this.stats.loading = { start: startTime, first: endTime, end: endTime };
        this.stats.loaded = fetched.byteLength;
        this.stats.total = fetched.byteLength;
        callbacks.onSuccess({ url: context.url, data: fetched }, this.stats, context, null);
        return;
      }

      callbacks.onError({ code: 503, text: 'All distributed backend edge nodes failed or timed out' }, context, null, this.stats);
    }

    private orderedEdges(): string[] {
      const all = Array.from(new Set(opts.getEdgeNodes().filter(Boolean)));
      return all.length > 0 ? all : [''];
    }
  };
}
