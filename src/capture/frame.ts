import { canonical, fail, FormatError, utf8 } from '../common/value.js';
import { parseJson } from '../common/json.js';

const MAGIC = Buffer.from('RVW1');
const HEADER_BYTES = 12;
export const PAYLOAD_LIMIT = 16384;
export const CAPTURE_LIMIT = 8 * 1024 * 1024;

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let remainder = index;
  for (let bit = 0; bit < 8; bit++) {
    remainder = (remainder >>> 1) ^ ((remainder & 1) ? 0xedb88320 : 0);
  }
  return remainder >>> 0;
});

export function crc32(buffer: Uint8Array): number {
  let remainder = 0xffffffff;
  for (const byte of buffer) remainder = (remainder >>> 8) ^ crcTable[(remainder ^ byte) & 255]!;
  return (remainder ^ 0xffffffff) >>> 0;
}

export function encodeFrame(value: unknown): Buffer {
  return wrapPayload(Buffer.from(canonical(value)));
}

export function wrapPayload(payload: Buffer): Buffer {
  if (payload.length === 0 || payload.length > PAYLOAD_LIMIT) fail('frame-size', 'frame payload is outside its size limit');
  const out = Buffer.allocUnsafe(HEADER_BYTES + payload.length);
  MAGIC.copy(out);
  out.writeUInt32BE(payload.length, 4);
  out.writeUInt32BE(crc32(payload), 8);
  payload.copy(out, HEADER_BYTES);
  return out;
}

export interface Frame {
  start: number;
  end: number;
  raw: Buffer;
  value: unknown;
}

export interface FramingProgress {
  nextOffset: number;
  partialBytes: number;
  expectedBytes: number;
  phase: 'header' | 'payload';
}

export class FrameReader {
  private readonly header = Buffer.alloc(HEADER_BYTES);
  private headerUsed = 0;
  private payload: Buffer | null = null;
  private payloadUsed = 0;
  private nextOffset = 0;
  private closed = false;
  private failed = false;

  constructor(private readonly onFrame: (frame: Frame) => void) {}

  push(chunk: Buffer): void {
    this.requireOpen();
    let at = 0;
    try {
      while (at < chunk.length) {
        if (!this.payload) {
          const take = Math.min(chunk.length - at, HEADER_BYTES - this.headerUsed);
          chunk.copy(this.header, this.headerUsed, at, at + take);
          this.headerUsed += take;
          at += take;
          this.checkMagic();
          if (this.headerUsed === HEADER_BYTES) this.startPayload();
        } else {
          const take = Math.min(chunk.length - at, this.payload.length - this.payloadUsed);
          chunk.copy(this.payload, this.payloadUsed, at, at + take);
          this.payloadUsed += take;
          at += take;
          if (this.payloadUsed === this.payload.length) this.deliverFrame();
        }
      }
    } catch (error) {
      this.failed = true;
      throw error;
    }
  }

  progress(): FramingProgress {
    return {
      nextOffset: this.nextOffset,
      partialBytes: this.headerUsed + this.payloadUsed,
      expectedBytes: HEADER_BYTES + (this.payload?.length ?? 0),
      phase: this.payload ? 'payload' : 'header',
    };
  }

  finish(allowPartial = false): FramingProgress {
    this.requireOpen();
    this.closed = true;
    const progress = this.progress();
    if (progress.partialBytes && !allowPartial) fail('truncated', 'capture ended inside a frame', this.nextOffset);
    return progress;
  }

  private requireOpen(): void {
    if (this.closed || this.failed) fail('reader-closed', 'the frame reader has already ended');
  }

  private checkMagic(): void {
    for (let idx = 0; idx < Math.min(MAGIC.length, this.headerUsed); idx++) {
      if (this.header[idx] !== MAGIC[idx]) fail('frame-magic', 'invalid frame marker', this.nextOffset + idx);
    }
  }

  private startPayload(): void {
    const size = this.header.readUInt32BE(4);
    if (size === 0 || size > PAYLOAD_LIMIT) fail('frame-size', 'invalid declared payload length', this.nextOffset);
    if (this.nextOffset + HEADER_BYTES + size > CAPTURE_LIMIT) {
      fail('capture-size', 'capture exceeds its byte limit', this.nextOffset);
    }
    this.payload = Buffer.allocUnsafe(size);
    this.payloadUsed = 0;
  }

  private deliverFrame(): void {
    const payload = this.payload!;
    const start = this.nextOffset;
    if (crc32(payload) !== this.header.readUInt32BE(8)) {
      fail('frame-crc', 'frame payload checksum differs', start);
    }
    let value: unknown;
    try {
      value = parseJson(utf8(payload, 'frame payload'));
    } catch (error) {
      if (error instanceof FormatError) throw new FormatError(error.code, error.message, start);
      throw error;
    }
    const raw = Buffer.concat([this.header, payload]);
    this.onFrame({start, end: start + raw.length, raw, value});
    this.nextOffset += raw.length;
    this.headerUsed = 0;
    this.payloadUsed = 0;
    this.payload = null;
  }
}
