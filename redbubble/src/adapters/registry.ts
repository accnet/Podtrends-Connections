import type { MarketplaceAdapter } from './types';
import { redbubbleAdapter } from './redbubble/adapter';

const adapters: MarketplaceAdapter[] = [redbubbleAdapter];

export function resolveAdapterForUrl(rawUrl: string): MarketplaceAdapter | null {
  try {
    const url = new URL(rawUrl);
    return adapters.find((a) => a.canHandle(url)) ?? null;
  } catch {
    return null;
  }
}

export function listAdapters(): MarketplaceAdapter[] {
  return [...adapters];
}
