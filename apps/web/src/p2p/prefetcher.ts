import { fetchChannelSegments } from '../lib/api';
import type { ChannelSegmentsResponse, PrefetchStatus, SegmentResource } from '../types';
import type { P2PEngine } from './p2pEngine';

const WINDOW_AHEAD = 36;
const CONCURRENCY = 2;
const FETCH_TIMEOUT_MS = 10_000;
const FAILURE_COOLDOWN_MS = 6_000;

export interface PrefetcherOptions {
  channelId: string;
  engine: P2PEngine;
  getEdgeNodes: () => string[];
  onManifest?: (manifest: ChannelSegmentsResponse) => void;
  onStatus?: (status: PrefetchStatus) => void;
}

/**
 * Sliding-window concurrent segment prefetcher for "从头开始播放" (From-Start / DVR mode).
 * - Pulls the server segment resource list first, then prefetches segments ahead of the
 *   current playback position via WebRTC P2P peers first, falling back to single-node
 *   round-robin HTTP (no aggressive hedging) with hard timeouts and failure backoff.
 * - Automatically yields whenever hls.js is actively fetching an urgent playback segment
 *   so background prefetching never starves the video player's connection pool.
 */
export class SegmentPrefetcher {
  private segments: SegmentResource[] = [];
  private currentSeq = 0;
  private stopped = false;
  private refreshTimer: number | null = null;
  private retryTimer: number | null = null;
  private unsubIdle: (() => void) | null = null;
  private pumpScheduled = false;
  private activeWorkers = 0;
  private inProgress = new Set<string>();
  private failedUntil = new Map<string, number>();
  private abortController = new AbortController();

  constructor(private readonly opts: PrefetcherOptions) {}

  async start(): Promise<ChannelSegmentsResponse | null> {
    this.stopped = false;
    this.unsubIdle = this.opts.engine.onForegroundIdle(() => {
      if (!this.stopped) this.schedulePump();
    });

    const manifest = await this.refreshManifest();
    if (manifest && manifest.segments.length > 0) {
      this.currentSeq = manifest.segments[0].seq;
    }
    this.emitStatus();
    this.schedulePump();

    // Refresh resource list periodically so newly produced live segments enter the window
    this.refreshTimer = window.setInterval(() => {
      if (!this.stopped) {
        void this.refreshManifest().then(() => this.schedulePump());
      }
    }, 15_000);

    return manifest;
  }

  stop(): void {
    this.stopped = true;
    if (this.refreshTimer !== null) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.unsubIdle?.();
    this.unsubIdle = null;
    this.abortController.abort();
    this.inProgress.clear();
    this.failedUntil.clear();
    this.opts.onStatus?.({
      active: false,
      totalSegments: this.segments.length,
      cachedSegments: this.countCachedTotal(),
      windowCached: 0,
      windowSize: 0,
    });
  }

  updateCurrentSeq(seq: number): void {
    if (!Number.isFinite(seq)) return;
    this.currentSeq = seq;
    this.emitStatus();
    this.schedulePump();
  }

  private async refreshManifest(): Promise<ChannelSegmentsResponse | null> {
    const manifest = await fetchChannelSegments(this.opts.getEdgeNodes(), this.opts.channelId);
    if (!manifest || this.stopped) return null;
    this.segments = manifest.segments || [];
    this.opts.onManifest?.(manifest);
    this.emitStatus();
    return manifest;
  }

  private getWindowSegments(): SegmentResource[] {
    if (this.segments.length === 0) return [];
    let startIdx = this.segments.findIndex((s) => s.seq >= this.currentSeq);
    if (startIdx < 0) startIdx = Math.max(0, this.segments.length - WINDOW_AHEAD);
    return this.segments.slice(startIdx, startIdx + WINDOW_AHEAD);
  }

  private schedulePump(): void {
    if (this.stopped || this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  private pump(): void {
    if (this.stopped) return;
    // Yield to hls.js foreground segment loads so playback never competes for sockets
    if (this.opts.engine.isForegroundLoading()) return;

    const now = Date.now();
    const windowSegs = this.getWindowSegments();
    let hasDeferredRetry = false;

    while (this.activeWorkers < CONCURRENCY) {
      if (this.opts.engine.isForegroundLoading()) break;

      const next = windowSegs.find((seg) => {
        if (this.opts.engine.cache.has(seg.filename) || this.inProgress.has(seg.filename)) {
          return false;
        }
        const cooldown = this.failedUntil.get(seg.filename);
        if (cooldown && cooldown > now) {
          hasDeferredRetry = true;
          return false;
        }
        return true;
      });
      if (!next) break;

      this.activeWorkers += 1;
      this.inProgress.add(next.filename);

      void this.prefetchOne(next)
        .finally(() => {
          this.inProgress.delete(next.filename);
          this.activeWorkers -= 1;
          this.emitStatus();
          if (!this.stopped) {
            this.schedulePump();
          }
        });
    }

    if (hasDeferredRetry && this.retryTimer === null && !this.stopped) {
      this.retryTimer = window.setTimeout(() => {
        this.retryTimer = null;
        this.schedulePump();
      }, FAILURE_COOLDOWN_MS);
    }
  }

  private async prefetchOne(seg: SegmentResource): Promise<void> {
    if (this.stopped || this.opts.engine.cache.has(seg.filename)) return;

    const result = await this.opts.engine.dedupFetch(seg.filename, async () => {
      if (this.stopped) return null;

      // 1. Try connected WebRTC P2P peers first
      try {
        const p2pData = await this.opts.engine.fetchSegmentFromPeers(seg.filename, 1800);
        if (this.stopped) return null;
        if (p2pData && p2pData.byteLength > 0) {
          this.opts.engine.recordP2PDownload(seg.filename, p2pData);
          return p2pData;
        }
      } catch {
        // fall through to backend HTTP nodes
      }

      if (this.stopped) return null;

      // 2. Sequential round-robin across backend nodes with hard 10s per-attempt timeout
      // (no parallel hedging in background prefetch so browser sockets stay uncongested).
      const edges = Array.from(new Set(this.opts.getEdgeNodes().filter(Boolean)));
      if (edges.length === 0) return null;

      const offset = edges.length > 1 ? Math.abs(seg.seq) % edges.length : 0;
      const rotated = [...edges.slice(offset), ...edges.slice(0, offset)];

      for (const edge of rotated) {
        if (this.stopped) return null;
        const ctrl = new AbortController();
        const onParentAbort = () => ctrl.abort();
        this.abortController.signal.addEventListener('abort', onParentAbort, { once: true });
        const timer = window.setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);

        try {
          const url = `${edge.replace(/\/+$/, '')}/hls/${encodeURIComponent(this.opts.channelId)}/${encodeURIComponent(seg.filename)}`;
          const resp = await fetch(url, { signal: ctrl.signal });
          if (!resp.ok) continue;
          const buf = await resp.arrayBuffer();
          if (!buf.byteLength) continue;
          if (this.stopped) return null;
          this.opts.engine.setActiveEdgeNode(edge);
          this.opts.engine.recordHttpDownload(seg.filename, buf);
          return buf;
        } catch {
          // try next edge node
        } finally {
          clearTimeout(timer);
          this.abortController.signal.removeEventListener('abort', onParentAbort);
        }
      }
      return null;
    });

    if (!result && !this.stopped) {
      this.failedUntil.set(seg.filename, Date.now() + FAILURE_COOLDOWN_MS);
    } else {
      this.failedUntil.delete(seg.filename);
    }
  }

  private countCachedTotal(): number {
    let count = 0;
    for (const seg of this.segments) {
      if (this.opts.engine.cache.has(seg.filename)) count += 1;
    }
    return count;
  }

  private emitStatus(): void {
    const win = this.getWindowSegments();
    let windowCached = 0;
    for (const seg of win) {
      if (this.opts.engine.cache.has(seg.filename)) windowCached += 1;
    }
    this.opts.onStatus?.({
      active: !this.stopped,
      totalSegments: this.segments.length,
      cachedSegments: this.countCachedTotal(),
      windowCached,
      windowSize: win.length,
    });
  }
}
