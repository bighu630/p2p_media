export class SegmentCache {
  private map = new Map<string, ArrayBuffer>();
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

  keys(): string[] {
    return Array.from(this.map.keys());
  }

  get size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }
}
