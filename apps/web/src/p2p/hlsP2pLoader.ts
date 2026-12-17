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
  edgeNodes: string[];
  getActiveEdgeNode: () => string;
  onEdgeNodeSwitch?: (newEdgeUrl: string) => void;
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

export function createHlsP2PLoader(opts: P2PLoaderOptions) {
  const BaseLoader = Hls.DefaultConfig.loader;

  return class HlsP2PLoader implements Loader<LoaderContext> {
    private inner: Loader<LoaderContext>;
    private aborted = false;
    private abortController: AbortController | null = null;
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
      for (let i = 0; i < candidates.length; i++) {
        const edge = candidates[i];
        const url = rewriteToEdge(context.url, edge);
        try {
          const resp = await fetch(url, { cache: 'no-store' });
          if (resp.ok) {
            if (edge !== opts.getActiveEdgeNode()) {
              opts.onEdgeNodeSwitch?.(edge);
              opts.engine.setActiveEdgeNode(edge);
            }
            const text = await resp.text();
            const now = performance.now();
            this.stats.loading = { start: now - 10, first: now - 5, end: now };
            this.stats.loaded = text.length;
            this.stats.total = text.length;
            callbacks.onSuccess({ url, data: text }, this.stats, context, resp);
            return;
          }
        } catch {
          // Try next healthy distributed edge node
        }
      }

      // Final fallback to hls.js default loader so hls.js manages retries cleanly
      this.inner.load(context, config, callbacks);
    }

    private async loadSegmentP2PFirst(
      context: LoaderContext,
      callbacks: LoaderCallbacks<LoaderContext>
    ): Promise<void> {
      const startTime = performance.now();
      const filename = extractSegmentFilename(context.url);

      // 1. Try local cache & Browser-to-Browser WebRTC DataChannel P2P swarm first!
      try {
        const p2pData = await opts.engine.fetchSegmentFromPeers(filename, 2200);
        if (this.aborted) return;
        if (p2pData && p2pData.byteLength > 0) {
          const endTime = performance.now();
          opts.engine.recordP2PDownload(filename, p2pData);
          this.stats.loading = { start: startTime, first: endTime, end: endTime };
          this.stats.loaded = p2pData.byteLength;
          this.stats.total = p2pData.byteLength;
          callbacks.onSuccess({ url: context.url, data: p2pData }, this.stats, context, null);
          return;
        }
      } catch {
        // Fall through to HTTP backend edge nodes
      }

      if (this.aborted) return;

      // 2. Fallback to Distributed Go Backend Edge Nodes (with automatic multi-node failover)
      const candidates = this.orderedEdges();
      this.abortController = new AbortController();

      for (const edge of candidates) {
        if (this.aborted) return;
        const targetUrl = rewriteToEdge(context.url, edge);
        try {
          const resp = await fetch(targetUrl, { signal: this.abortController.signal });
          if (!resp.ok) continue;

          const buf = await resp.arrayBuffer();
          if (this.aborted) return;

          if (edge !== opts.getActiveEdgeNode()) {
            opts.onEdgeNodeSwitch?.(edge);
            opts.engine.setActiveEdgeNode(edge);
          }

          opts.engine.recordHttpDownload(filename, buf);
          const endTime = performance.now();
          this.stats.loading = { start: startTime, first: endTime, end: endTime };
          this.stats.loaded = buf.byteLength;
          this.stats.total = buf.byteLength;
          callbacks.onSuccess({ url: targetUrl, data: buf }, this.stats, context, resp);
          return;
        } catch {
          if (this.aborted) return;
          // Try next edge node
        }
      }

      callbacks.onError({ code: 503, text: 'All distributed backend edge nodes failed' }, context, null, this.stats);
    }

    private orderedEdges(): string[] {
      const active = opts.getActiveEdgeNode();
      const all = Array.from(new Set([active, ...opts.edgeNodes].filter(Boolean)));
      return all.length > 0 ? all : [''];
    }
  };
}
