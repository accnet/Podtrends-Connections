/** Stored records → bodies of the sync API, row by row as in docs/merch-research/INTEGRATION-GUIDE.md section 4. Pure. */
import type { CollectionSession, RankingObservation } from '../types/models';
import type { DataClass, FinalizePayload, ItemPayload, PagePayload, SessionPayload, SyncTrigger } from './contract';

const MAX_TEXT = 1000;

/** One line without control characters, or undefined when nothing is left. */
function line(value: string | null | undefined, limit = MAX_TEXT): string | undefined {
  // eslint-disable-next-line no-control-regex
  const clean = (value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return Array.from(clean).slice(0, limit).join('') || undefined;
}

/** "Item preview, X designed and sold by NAME." names the artist. The stored title should not be that text, but a page the
 * parser did not understand falls back to it, and an artist's name must not leave this computer. */
function title(value: string): string {
  return line(value.replace(/^item preview,\s*/i, '').replace(/\s+designed and sold by\s.*$/is, '')) ?? '';
}

/** Undefined when the record has no usable id; the file import leaves such a row out as well. */
function toItem(record: RankingObservation): ItemPayload | undefined {
  const workId = /^[0-9]{1,16}$/.test(record.work_id) ? Number(record.work_id) : 0;
  if (!Number.isSafeInteger(workId) || workId < 1) return undefined;
  const currency = record.currency.trim().toUpperCase();
  const optional = {
    product_type: line(record.product_type),
    product_variant: line(record.product_variant),
    image_url: line(record.image_url),
    price: typeof record.price === 'number' && Number.isFinite(record.price) && record.price >= 0 ? record.price : undefined,
    currency: /^[A-Z]{3}$/.test(currency) ? currency : undefined,
    rank: record.rank !== null && Number.isInteger(record.rank) && record.rank > 0 ? record.rank : undefined,
  };
  return {
    position: record.position,
    work_id: workId,
    title: title(record.title),
    product_url: line(record.product_url) ?? '',
    ...(Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)) as Partial<ItemPayload>),
  };
}

/** The pages of a snapshot in order. A page without a usable record is left out. */
export function toPages(records: RankingObservation[]): PagePayload[] {
  const byPage = new Map<number, RankingObservation[]>();
  for (const record of records) byPage.set(record.page, [...(byPage.get(record.page) ?? []), record]);
  return [...byPage.entries()].sort(([a], [b]) => a - b).flatMap(([pageNo, page]) => {
    const sorted = [...page].sort((a, b) => a.position - b.position);
    const items = sorted.map(toItem).filter((item) => item !== undefined);
    if (items.length === 0) return [];
    const method = line(sorted[0]!.rank_method, 64);
    return [{
      page_no: pageNo,
      captured_at: sorted.map((record) => record.captured_at).sort()[0]!,
      ...(method ? { rank_method: method } : {}),
      items,
    }];
  });
}

const endedAs = (session: CollectionSession): 'completed' | 'failed' => (session.status === 'failed' ? 'failed' : 'completed');

export function toSession(
  session: CollectionSession,
  options: { trigger: SyncTrigger; dataClass: DataClass; extensionVersion: string },
): SessionPayload {
  return {
    market: /^[a-z]{2}$/i.test(session.country) ? session.country.toLowerCase() : 'us',
    category: session.category,
    sort_type: session.sort_type,
    started_at: session.started_at,
    collection_status: endedAs(session),
    trigger: options.trigger,
    data_class: options.dataClass,
    planned_pages: session.target_pages,
    extension_version: options.extensionVersion,
  };
}

export function toFinalize(
  session: CollectionSession,
  expected: FinalizePayload['expected'],
  abandoned: FinalizePayload['abandoned'],
): FinalizePayload {
  return {
    collection_status: endedAs(session),
    ...(session.block_reason ? { stop_reason: session.block_reason } : {}),
    finished_at: session.finished_at ?? session.updated_at,
    expected,
    abandoned,
  };
}
