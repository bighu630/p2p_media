import { fetchChannelSegments } from '../lib/api';
import type { ChannelSegmentsResponse, PrefetchStatus, SegmentResource } from '../types';
import type { P2PEngine } from './p2pEngine';

const WINDOW_AHEAD = 40; // ~80s ahead at 2s segments
const CONCURRENCY = 4;
const HEDGE_DELAY_MS = 500;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

export interface PrefetcherOptions {
  channelId: string;
  engine: P2PEngine;
  getEdgeNodes: () => string[];
  onManifest?: (manifest: ChannelSegmentsResponse) => void;
  onStatus?: (status: PrefetchStatus) => void;
}

/**
 * Sliding-window concurrent segment prefetcher for "从头开始播放" (From-Start / DVR mode).
 * Pulls the server segment resource list first, then concurrently fetches segments ahead
 * of the current playback position using all connected WebRTC P2P peers first and
 * parallel hedged HTTP across all distributed backend nodes on P2P miss.
 */
export class SegmentPrefetcher {
  private segments: SegmentResource[] = [];
  private currentSeq = 0;
  private stopped = false;
  private refreshTimer: number | null = null;
  private pumpScheduled = false;
  private activeWorkers = 0;
  private inProgress = new Set<string>();
  private abortController = new AbortController();

  constructor(private readonly opts: PrefetcherOptions) {}

  async start(): Promise<ChannelSegmentsResponse | null> {
    this.stopped = false;
    const manifest = await this.refreshManifest();
    if (manifest && manifest.segments.length > 0) {
      this.currentSeq = manifest.segments[0].seq;
    }
    this.emitStatus();
    this.schedulePump();

    // Keep resource list up to date while live stream appends new segments
    this.refreshTimer = window.setInterval(() => {
      if (!this.stopped) {
        void this.refreshManifest().then(() => this.schedulePump());
      }
    }, 6000);

    return manifest;
  }

  stop(): void {
    this.stopped = true;
    if (this.refreshTimer !== null) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.abortController.abort();
    this.inProgress.clear();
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
    const windowSegs = this.getWindowSegments();

    while (this.activeWorkers < CONCURRENCY) {
      const next = windowSegs.find(
        (seg) => !this.opts.engine.cache.has(seg.filename) && !this.inProgress.has(seg.filename)
      );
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
  }

  private async prefetchOne(seg: SegmentResource): Promise<void> {
    if (this.stopped || this.opts.engine.cache.has(seg.filename)) return;

    await this.opts.engine.dedupFetch(seg.filename, async () => {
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

      // 2. Parallel hedged HTTP across all distributed backend nodes
      const edges = Array.from(new Set(this.opts.getEdgeNodes().filter(Boolean)));
      if (edges.length === 0) return null;

      const offset = edges.length > 1 ? Math.abs(seg.seq) % edges.length : 0;
      const rotated = [...edges.slice(offset), ...edges.slice(0, offset)];
      const ctrl = new AbortController();
      const onParentAbort = () => ctrl.abort();
      this.abortController.signal.addEventListener('abort', onParentAbort, { once: true });

      const attempts = rotated.map(async (edge, i) => {
        if (i > 0) await delay(HEDGE_DELAY_MS * i);
        if (this.stopped || ctrl.signal.aborted) throw new Error('aborted');
        const url = `${edge.replace(/\/+$/, '')}/hls/${encodeURIComponent(this.opts.channelId)}/${encodeURIComponent(seg.filename)}`;
        const resp = await fetch(url, { signal: ctrl.signal });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const buf = await resp.arrayBuffer();
        if (!buf.byteLength) throw new Error('empty');
        return { edge, buf };
      });

      try {
        const winner = await firstSuccess(attempts);
        ctrl.abort();
        if (this.stopped) return null;
        this.opts.engine.setActiveEdgeNode(winner.edge);
        this.opts.engine.recordHttpDownload(seg.filename, winner.buf);
        return winner.buf;
      } catch {
        return null;
      } finally {
        this.abortController.signal.removeEventListener('abort', onParentAbort);
      }
    });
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
