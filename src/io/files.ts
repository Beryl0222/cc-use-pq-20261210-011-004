import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { link, open, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { eventOf } from '../capture/events.js';
import { CAPTURE_LIMIT, encodeFrame } from '../capture/frame.js';
import { parseJson } from '../common/json.js';
import { fail, FormatError, integer, utf8 } from '../common/value.js';
import { EvidenceCatalog, PACK_BYTE_LIMIT } from '../evidence/catalog.js';
import { JournalReader, type JournalReport } from '../review/journal.js';

export const PACKET_BYTE_LIMIT = 24 * 1024 * 1024;
const CHUNK_LIMIT = 64 * 1024;

export interface ReadOptions {
  chunkSize: number;
  prefix?: number;
  allowPartial?: boolean;
}

async function fromRegular<T>(
  path: string,
  limit: number,
  prefix: number | undefined,
  operation: (read: (size: number) => Promise<Buffer>, size: number) => Promise<T>,
): Promise<T> {
  const file = await open(path,constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const initial = await file.stat();
    if (!initial.isFile()) fail('input-kind','input must be a regular file');
    const size = prefix === undefined ? initial.size : prefix;
    if (size > limit) fail('input-size','input exceeds its byte limit');
    if (!Number.isSafeInteger(size) || size < 0 || size > initial.size) {
      fail('input-prefix','requested capture prefix is unavailable');
    }
    let offset = 0;
    const read = async (requested: number): Promise<Buffer> => {
      const length = Math.min(requested, size - offset);
      const buffer = Buffer.allocUnsafe(length);
      const {bytesRead} = await file.read(buffer,0,length,offset);
      if (bytesRead === 0 && length > 0) fail('input-changed','input shortened during the read');
      offset += bytesRead;
      return buffer.subarray(0,bytesRead);
    };
    const output = await operation(read,size);
    const final = await file.stat();
    if (offset !== size || final.size !== initial.size || final.mtimeMs !== initial.mtimeMs ||
        final.ctimeMs !== initial.ctimeMs) {
      fail('input-changed','input changed while it was being read');
    }
    return output;
  } finally {
    await file.close();
  }
}

export async function readText(path: string, max: number): Promise<string> {
  return fromRegular(path,max,undefined,async (read,size) => {
    const chunks: Buffer[] = [];
    let used = 0;
    while (used < size) {
      const chunk = await read(CHUNK_LIMIT);
      chunks.push(chunk);
      used += chunk.length;
    }
    return utf8(Buffer.concat(chunks,used),'input file');
  });
}

export async function readJson(path: string, max: number): Promise<unknown> {
  return parseJson(await readText(path,max));
}

export async function readCatalog(path: string): Promise<EvidenceCatalog> {
  return new EvidenceCatalog(await readJson(path,PACK_BYTE_LIMIT));
}

export async function readJournal(path: string, catalog: EvidenceCatalog, options: ReadOptions): Promise<JournalReport> {
  const width = integer(options.chunkSize,1,CHUNK_LIMIT,'read chunk size');
  const scanner = new JournalReader(catalog);
  return fromRegular(path,CAPTURE_LIMIT,options.prefix,async (read,size) => {
    let used = 0;
    while (used < size) {
      const chunk = await read(width);
      scanner.append(chunk);
      used += chunk.length;
    }
    return scanner.finish(options.allowPartial);
  });
}

export async function atomicNewFile(path: string, content: Buffer | string): Promise<void> {
  const dir = dirname(path);
  const scratch = join(dir,'.' + basename(path) + '.' + randomUUID() + '.tmp');
  const out = await open(scratch,'wx',0o600);
  try {
    try {
      await out.writeFile(content);
      await out.sync();
    } finally {
      await out.close();
    }
    try {
      await link(scratch,path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        fail('output-exists','the output already exists');
      }
      throw error;
    }
  } finally {
    await unlink(scratch);
  }
}

export async function encodeEvents(input: string, output: string): Promise<{bytes:number; frames:number}> {
  const inputText = await readText(input,CAPTURE_LIMIT);
  const rows = inputText.split('\n');
  if (rows.at(-1) === '') rows.pop();
  if (!rows.length) fail('event-empty','the event file is empty');
  const frames: Buffer[] = [];
  let bytes = 0;
  for (let index = 0; index < rows.length; index++) {
    let frame: Buffer;
    try {
      frame = encodeFrame(eventOf(parseJson(rows[index]!)));
    } catch (error) {
      if (error instanceof FormatError) {
        throw new FormatError(error.code,'event file line ' + (index + 1) + ': ' + error.message);
      }
      throw error;
    }
    bytes += frame.length;
    if (bytes > CAPTURE_LIMIT) fail('capture-size','encoded journal exceeds its byte limit');
    frames.push(frame);
  }
  await atomicNewFile(output,Buffer.concat(frames,bytes));
  return {bytes,frames:frames.length};
}
