import type {
  MarketplaceSource,
  PageContext,
  PageExtractionPayload,
  PageValidationResult,
  RawObservation,
} from '../types/models';

export interface MarketplaceAdapter {
  readonly id: MarketplaceSource;
  readonly displayName: string;
  canHandle(url: URL): boolean;
  validatePage(doc: Document, url: URL): PageValidationResult;
  extractPageContext(doc: Document, url: URL): PageContext;
  extractObservations(doc: Document, context: PageContext): RawObservation[];
  getNextPageUrl(doc: Document, url: URL, nextPage: number): string | null;
  collectPage(doc: Document, url: URL): PageExtractionPayload;
}
