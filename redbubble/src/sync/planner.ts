/** Cuts pages into batches. A page is never split over two batches (integration guide, section 5). */
import type { PagePayload } from './contract';

export interface BatchLimits {
  maxBytes: number;
  maxPages: number;
  maxObservations: number;
}

export interface PlannedBatch {
  body: string;
  bytes: number;
  pageNos: number[];
  observations: number;
}

const HEAD = '{"pages":[';
const TAIL = ']}';
const encoder = new TextEncoder();

/** A page that is too large alone still gets its own batch: the server has the last word and names the reason. */
export function* planBatches(pages: Iterable<PagePayload>, limits: BatchLimits): Generator<PlannedBatch> {
  let parts: string[] = [];
  let batch: PlannedBatch = { body: '', bytes: 0, pageNos: [], observations: 0 };

  const close = (): PlannedBatch => {
    const done = { ...batch, body: HEAD + parts.join(',') + TAIL, bytes: batch.bytes + HEAD.length + TAIL.length - 1 };
    parts = [];
    batch = { body: '', bytes: 0, pageNos: [], observations: 0 };
    return done;
  };

  for (const page of pages) {
    const text = JSON.stringify(page);
    const size = encoder.encode(text).length + 1; // and the comma in front of it
    const full =
      parts.length >= limits.maxPages ||
      batch.observations + page.items.length > limits.maxObservations ||
      batch.bytes + size + HEAD.length + TAIL.length > limits.maxBytes;
    if (parts.length > 0 && full) yield close();
    parts.push(text);
    batch.bytes += size;
    batch.pageNos.push(page.page_no);
    batch.observations += page.items.length;
  }
  if (parts.length > 0) yield close();
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
