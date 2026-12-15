/** Cuts pages into batches. A page is never split over two batches (integration guide, section 5). */
import type { PageOutcome, PagePayload } from './contract';
import { PAGE_OUTCOMES } from './contract';

export interface BatchLimits {
  maxBytes: number;
  maxPages: number;
  maxObservations: number;
}

export interface PlannedBatch {
  body: string;
  bytes: number;
  pageScanIds: string[];
  observations: number;
  outcomes: Record<PageOutcome, number>;
}

const HEAD = '{"pages":[';
const TAIL = ']}';
const encoder = new TextEncoder();

export function emptyOutcomes(): Record<PageOutcome, number> {
  return Object.fromEntries(PAGE_OUTCOMES.map((name) => [name, 0])) as Record<PageOutcome, number>;
}

/**
 * Yields a batch as soon as the next page would not fit, so a long session needs the memory of one batch.
 * A page that is too large alone still gets its own batch: the server has the last word and names the reason.
 */
export async function* planBatches(
  pages: AsyncIterable<PagePayload> | Iterable<PagePayload>,
  limits: BatchLimits
): AsyncGenerator<PlannedBatch> {
  let parts: string[] = [];
  let batch: PlannedBatch = { body: '', bytes: 0, pageScanIds: [], observations: 0, outcomes: emptyOutcomes() };

  const close = (): PlannedBatch => {
    const done = { ...batch, body: HEAD + parts.join(',') + TAIL, bytes: batch.bytes + HEAD.length + TAIL.length - 1 };
    parts = [];
    batch = { body: '', bytes: 0, pageScanIds: [], observations: 0, outcomes: emptyOutcomes() };
    return done;
  };

  for await (const page of pages) {
    const text = JSON.stringify(page);
    const size = encoder.encode(text).length + 1; // and the comma in front of it
    const full =
      parts.length >= limits.maxPages ||
      batch.observations + page.ads.length > limits.maxObservations ||
      batch.bytes + size + HEAD.length + TAIL.length > limits.maxBytes;
    if (parts.length > 0 && full) yield close();
    parts.push(text);
    batch.bytes += size;
    batch.pageScanIds.push(page.page_scan_id);
    batch.observations += page.ads.length;
    batch.outcomes[page.outcome] += 1;
  }
  if (parts.length > 0) yield close();
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
