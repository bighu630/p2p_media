export const CHUNK_SIZE = 16 * 1024; // 16 KiB safe SCTP message size across all browsers
export const HEADER_BYTES = 8; // 4 bytes reqId + 4 bytes chunkIndex

export type PeerControlMessage =
  | { type: 'have'; segmentId: string }
  | { type: 'req'; reqId: number; segmentId: string }
  | { type: 'nack'; reqId: number; segmentId: string }
  | { type: 'meta'; reqId: number; segmentId: string; totalBytes: number; totalChunks: number };

export function encodeChunkFrame(reqId: number, chunkIndex: number, slice: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(HEADER_BYTES + slice.byteLength);
  const view = new DataView(buf);
  view.setUint32(0, reqId, false);
  view.setUint32(4, chunkIndex, false);
  new Uint8Array(buf, HEADER_BYTES).set(slice);
  return buf;
}

export function decodeChunkFrame(buf: ArrayBuffer): {
  reqId: number;
  chunkIndex: number;
  payload: Uint8Array;
} {
  const view = new DataView(buf);
  const reqId = view.getUint32(0, false);
  const chunkIndex = view.getUint32(4, false);
  const payload = new Uint8Array(buf, HEADER_BYTES);
  return { reqId, chunkIndex, payload };
}
