import { PIECE_SIZE, type CachedSegmentMeta } from './protocol';

const MAX_PARTIAL_SEGMENTS = 24;

export interface PartialSegment {
  segmentId: string;
  totalBytes: number;
  totalPieces: number;
  buffer: Uint8Array;
  have: Uint8Array; // 1 = piece present, 0 = missing
  receivedCount: number;
  updatedAt: number;
}

export class SegmentCache {
  private map = new Map<string, ArrayBuffer>();
  private partials = new Map<string, PartialSegment>();
  private totalBytes = 0;

  constructor(private readonly maxBytes = 192 * 1024 * 1024) {}

  get(segmentId: string): ArrayBuffer | undefined {
    const buf = this.map.get(segmentId);
    if (!buf) return undefined;
    // Refresh LRU order
    this.map.delete(segmentId);
    this.map.set(segmentId, buf);
    return buf;
  }

  has(segmentId: string): boolean {
    return this.map.has(segmentId);
  }

  set(segmentId: string, data: ArrayBuffer): void {
    // Remove any in-progress partial copy once full segment is stored
    this.partials.delete(segmentId);

    const prev = this.map.get(segmentId);
    if (prev) {
      this.totalBytes -= prev.byteLength;
      this.map.delete(segmentId);
    }
    this.map.set(segmentId, data);
    this.totalBytes += data.byteLength;

    while (this.totalBytes > this.maxBytes && this.map.size > 1) {
      const oldestKey = this.map.keys().next().value;
      if (!oldestKey) break;
      const oldestVal = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldestVal) {
        this.totalBytes -= oldestVal.byteLength;
      }
    }
  }

  initPartial(segmentId: string, totalBytes: number): PartialSegment {
    const existing = this.partials.get(segmentId);
    if (existing && existing.totalBytes === totalBytes) {
      existing.updatedAt = Date.now();
      return existing;
    }

    const totalPieces = Math.max(1, Math.ceil(totalBytes / PIECE_SIZE));
    const partial: PartialSegment = {
      segmentId,
      totalBytes,
      totalPieces,
      buffer: new Uint8Array(totalBytes),
      have: new Uint8Array(totalPieces),
      receivedCount: 0,
      updatedAt: Date.now(),
    };
    this.partials.set(segmentId, partial);

    // Bound number of concurrent partial segments
    while (this.partials.size > MAX_PARTIAL_SEGMENTS) {
      let oldestKey: string | null = null;
      let oldestTs = Infinity;
      for (const [k, v] of this.partials.entries()) {
        if (k !== segmentId && v.updatedAt < oldestTs) {
          oldestTs = v.updatedAt;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      this.partials.delete(oldestKey);
    }

    return partial;
  }

  getPartial(segmentId: string): PartialSegment | undefined {
    return this.partials.get(segmentId);
  }

  deletePartial(segmentId: string): void {
    this.partials.delete(segmentId);
  }

  /**
   * Store a single 64 KiB piece into a partial segment.
   * When the final piece arrives, automatically promotes to the complete LRU cache.
   */
  setPiece(
    segmentId: string,
    totalBytes: number,
    pieceIndex: number,
    data: Uint8Array
  ): { isNew: boolean; completed: boolean; buffer?: ArrayBuffer } {
    const full = this.map.get(segmentId);
    if (full) {
      return { isNew: false, completed: true, buffer: full };
    }

    const partial = this.initPartial(segmentId, totalBytes);
    if (pieceIndex < 0 || pieceIndex >= partial.totalPieces) {
      return { isNew: false, completed: false };
    }

    const start = pieceIndex * PIECE_SIZE;
    const expectedLen = Math.min(PIECE_SIZE, totalBytes - start);
    if (data.byteLength !== expectedLen) {
      return { isNew: false, completed: false };
    }

    if (partial.have[pieceIndex] === 1) {
      return { isNew: false, completed: false };
    }

    partial.buffer.set(data, start);
    partial.have[pieceIndex] = 1;
    partial.receivedCount += 1;
    partial.updatedAt = Date.now();

    if (partial.receivedCount >= partial.totalPieces) {
      const completedBuf = partial.buffer.buffer as ArrayBuffer;
      this.set(segmentId, completedBuf);
      return { isNew: true, completed: true, buffer: completedBuf };
    }

    return { isNew: true, completed: false };
  }

  /**
   * Mark a piece range already written directly into `partial.buffer` (used by HTTP streaming reader).
   */
  markPartialPieceReady(segmentId: string, pieceIndex: number): { completed: boolean; buffer?: ArrayBuffer } {
    const partial = this.partials.get(segmentId);
    if (!partial || pieceIndex < 0 || pieceIndex >= partial.totalPieces) {
      return { completed: false };
    }
    if (partial.have[pieceIndex] === 0) {
      partial.have[pieceIndex] = 1;
      partial.receivedCount += 1;
      partial.updatedAt = Date.now();
    }
    if (partial.receivedCount >= partial.totalPieces) {
      const completedBuf = partial.buffer.buffer as ArrayBuffer;
      this.set(segmentId, completedBuf);
      return { completed: true, buffer: completedBuf };
    }
    return { completed: false };
  }

  getPiece(segmentId: string, pieceIndex: number): Uint8Array | null {
    const full = this.map.get(segmentId);
    if (full) {
      const start = pieceIndex * PIECE_SIZE;
      if (start < 0 || start >= full.byteLength) return null;
      const len = Math.min(PIECE_SIZE, full.byteLength - start);
      return new Uint8Array(full, start, len);
    }

    const partial = this.partials.get(segmentId);
    if (partial && pieceIndex >= 0 && pieceIndex < partial.totalPieces && partial.have[pieceIndex] === 1) {
      const start = pieceIndex * PIECE_SIZE;
      const len = Math.min(PIECE_SIZE, partial.totalBytes - start);
      return partial.buffer.subarray(start, start + len);
    }

    return null;
  }

  hasPiece(segmentId: string, pieceIndex: number): boolean {
    const full = this.map.get(segmentId);
    if (full) {
      return pieceIndex >= 0 && pieceIndex * PIECE_SIZE < full.byteLength;
    }
    const partial = this.partials.get(segmentId);
    return Boolean(partial && pieceIndex >= 0 && pieceIndex < partial.totalPieces && partial.have[pieceIndex] === 1);
  }

  getMeta(segmentId: string): CachedSegmentMeta | null {
    const full = this.map.get(segmentId);
    if (full) {
      return {
        segmentId,
        totalBytes: full.byteLength,
        totalPieces: Math.max(1, Math.ceil(full.byteLength / PIECE_SIZE)),
      };
    }
    const partial = this.partials.get(segmentId);
    if (partial) {
      return {
        segmentId,
        totalBytes: partial.totalBytes,
        totalPieces: partial.totalPieces,
      };
    }
    return null;
  }

  listRecentMeta(limit = 40): CachedSegmentMeta[] {
    const keys = Array.from(this.map.keys()).slice(-limit);
    const out: CachedSegmentMeta[] = [];
    for (const segmentId of keys) {
      const buf = this.map.get(segmentId);
      if (!buf) continue;
      out.push({
        segmentId,
        totalBytes: buf.byteLength,
        totalPieces: Math.max(1, Math.ceil(buf.byteLength / PIECE_SIZE)),
      });
    }
    return out;
  }

  keys(): string[] {
    return Array.from(this.map.keys());
  }

  get size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
    this.partials.clear();
    this.totalBytes = 0;
  }
}
