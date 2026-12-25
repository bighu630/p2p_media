export const PIECE_SIZE = 64 * 1024; // 64 KiB swarm piece for fine-grained parallel P2P & streaming relay
export const CHUNK_SIZE = 16 * 1024; // 16 KiB safe SCTP message size across all browsers
export const HEADER_BYTES = 12; // 4B reqId + 4B offsetInPiece + 4B pieceTotalBytes

export interface CachedSegmentMeta {
  segmentId: string;
  totalBytes: number;
  totalPieces: number;
}

export type PeerControlMessage =
  | { type: 'have_full'; segmentId: string; totalBytes: number; totalPieces: number }
  | { type: 'have_batch'; segments: CachedSegmentMeta[] }
  | { type: 'have_pieces'; segmentId: string; pieces: number[]; totalBytes: number; totalPieces: number }
  | { type: 'req_piece'; reqId: number; segmentId: string; pieceIndex: number }
  | { type: 'cancel'; reqId: number }
  | { type: 'nack'; reqId: number; segmentId: string; pieceIndex: number; reason: 'missing' | 'busy' };

export function encodePieceFrame(
  reqId: number,
  offsetInPiece: number,
  pieceTotalBytes: number,
  slice: Uint8Array
): ArrayBuffer {
  const buf = new ArrayBuffer(HEADER_BYTES + slice.byteLength);
  const view = new DataView(buf);
  view.setUint32(0, reqId, false);
  view.setUint32(4, offsetInPiece, false);
  view.setUint32(8, pieceTotalBytes, false);
  new Uint8Array(buf, HEADER_BYTES).set(slice);
  return buf;
}

export function decodePieceFrame(buf: ArrayBuffer): {
  reqId: number;
  offsetInPiece: number;
  pieceTotalBytes: number;
  payload: Uint8Array;
} | null {
  if (buf.byteLength < HEADER_BYTES) return null;
  const view = new DataView(buf);
  const reqId = view.getUint32(0, false);
  const offsetInPiece = view.getUint32(4, false);
  const pieceTotalBytes = view.getUint32(8, false);
  const payload = new Uint8Array(buf, HEADER_BYTES);
  return { reqId, offsetInPiece, pieceTotalBytes, payload };
}
