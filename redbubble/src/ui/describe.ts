/** Words for the states that the pages show. */
import type { BlockReason, CaptureMode, CollectionSession } from '../types/models';

const BLOCKS: Record<NonNullable<BlockReason>, string> = {
  cloudflare_challenge: 'a Cloudflare check',
  captcha: 'a CAPTCHA',
  access_denied: 'an access refusal (HTTP 403)',
  rate_limited: 'too many requests (HTTP 429)',
  invalid_page: 'a page that is no listing',
  context_mismatch: 'a page of another list',
  stale_dom: 'a page that did not update',
  empty_products: 'a page without products',
};
export const describeBlock = (reason: BlockReason): string => (reason ? BLOCKS[reason] : 'an access restriction');

const MODES: Record<CaptureMode, string> = {
  current_page: 'Current page',
  multi_assisted: 'You turn the pages',
  multi_auto: 'Turns pages by itself',
  scheduled_auto: 'Scheduled',
};
export const describeMode = (mode: CaptureMode): string => MODES[mode] ?? mode;

export const isOpen = (session: CollectionSession | null): session is CollectionSession =>
  session !== null && ['running', 'paused', 'paused_blocked'].includes(session.status);
export const sessionName = (session: CollectionSession): string =>
  `${session.synthetic ? 'Test snapshot: ' : ''}${session.country} · ${session.category}`;
export const completedPages = (session: CollectionSession): number =>
  Object.values(session.pages).filter((page) => page.status === 'completed').length;
export const duplicatePercent = (session: CollectionSession): number =>
  (session.quality_summary?.duplicate_rate ?? session.duplicate_rate ??
    (session.total_records > 0 ? session.duplicate_count / session.total_records : 0)) * 100;
