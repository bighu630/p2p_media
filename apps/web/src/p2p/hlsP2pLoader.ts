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
  channelId: string;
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

function parsePlaylistSegments(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (isMediaSegmentUrl(line)) {
      out.push(extractSegmentFilename(line));
    }
  }
  return out;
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
        void this.loadPlaylistShared(context, config, callbacks);
        return;
      }

      void this.loadSegmentSwarmFirst(context, callbacks);
    }

    private async loadPlaylistShared(
      context: LoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<LoaderContext>
    ): Promise<void> {
      const ctrl = new AbortController();
      this.abortController = ctrl;
      const startTime = performance.now();
      const kind = context.url.includes('dvr.m3u8') ? 'dvr' : 'live';
      const edges = this.orderedEdges();

      const result = await opts.engine.acquirePlaylist({
        kind,
        originalUrl: context.url,
        edgeNodes: edges,
        signal: ctrl.signal,
      });

      if (this.aborted || this.settled) return;

      if (result && result.text) {
        this.settled = true;
        if (kind === 'live') {
          const filenames = parsePlaylistSegments(result.text);
          if (filenames.length > 0) {
            opts.engine.onLivePlaylistSegments(filenames, opts.channelId, edges);
          }
        }
        const endTime = Math.max(startTime + 1, performance.now());
        this.stats.loading = { start: startTime, first: endTime, end: endTime };
        this.stats.loaded = result.text.length;
        this.stats.total = result.text.length;
        callbacks.onSuccess({ url: result.url, data: result.text }, this.stats, context, null);
        return;
      }

      // Fallback to hls.js built-in loader so retry policies apply cleanly
      this.settled = true;
      this.inner.load(context, config, callbacks);
    }

    private async loadSegmentSwarmFirst(
      context: LoaderContext,
      callbacks: LoaderCallbacks<LoaderContext>
    ): Promise<void> {
      const startTime = performance.now();
      const filename = extractSegmentFilename(context.url);

      // 0. Instant hit from local LRU segment cache (populated by live/DVR prefetcher or prior loads).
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
        // Note: intentionally do not bind this loader's abort signal to the shared swarm acquisition
        // so an in-progress HTTP/P2P seed serving other peers finishes cleanly and warms the cache.
        fetched = await opts.engine.acquireSegment(filename, {
          channelId: opts.channelId,
          seq,
          edgeNodes: this.orderedEdges(),
          segmentUrl: context.url,
          urgent: true,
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

      callbacks.onError(
        { code: 503, text: 'Segment unavailable from P2P swarm and backend nodes' },
        context,
        null,
        this.stats
      );
    }

    private orderedEdges(): string[] {
      const all = Array.from(new Set(opts.getEdgeNodes().filter(Boolean)));
      return all.length > 0 ? all : [''];
    }
  };
}
