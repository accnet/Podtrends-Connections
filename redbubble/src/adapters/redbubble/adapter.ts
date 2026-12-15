import type { MarketplaceAdapter } from '../types';
import type {
  PageContext,
  PageExtractionPayload,
  PageValidationResult,
  RawObservation,
} from '../../types/models';
import {
  extractRedbubblePageContext,
  isRedbubbleHost,
  validateRedbubblePage,
} from './validator';
import {
  diagnoseEmptyRedbubbleDom,
  extractRedbubbleNextPageUrl,
  extractRedbubbleObservations,
  extractRedbubblePageWithDiagnostics,
} from './extractor';

export class RedbubbleAdapter implements MarketplaceAdapter {
  readonly id = 'redbubble' as const;
  readonly displayName = 'Redbubble';

  canHandle(url: URL): boolean {
    return isRedbubbleHost(url);
  }

  validatePage(doc: Document, url: URL): PageValidationResult {
    return validateRedbubblePage(doc, url);
  }

  extractPageContext(doc: Document, url: URL): PageContext {
    return extractRedbubblePageContext(doc, url);
  }

  extractObservations(doc: Document, context: PageContext): RawObservation[] {
    return extractRedbubbleObservations(doc, context);
  }

  getNextPageUrl(doc: Document, url: URL, nextPage: number): string | null {
    return extractRedbubbleNextPageUrl(doc, url, nextPage);
  }

  collectPage(doc: Document, url: URL): PageExtractionPayload {
    const capturedAt = new Date().toISOString();
    const validation = this.validatePage(doc, url);

    if (!validation.valid || !validation.context) {
      const fallbackContext =
        validation.context ?? this.extractPageContext(doc, url);
      return {
        validation,
        context: fallbackContext,
        observations: [],
        nextPageUrl: null,
        capturedAt,
      };
    }

    const { observations, diagnostics } = extractRedbubblePageWithDiagnostics(
      doc,
      validation.context,
    );
    const nextPageUrl = this.getNextPageUrl(
      doc,
      url,
      validation.context.page + 1,
    );

    if (observations.length === 0) {
      return {
        validation: {
          ...validation,
          valid: false,
          blockReason: 'empty_products',
          message: diagnoseEmptyRedbubbleDom(doc, url),
        },
        context: validation.context,
        observations: [],
        nextPageUrl,
        domDiagnostics: diagnostics,
        capturedAt,
      };
    }

    return {
      validation,
      context: validation.context,
      observations,
      nextPageUrl,
      domDiagnostics: diagnostics,
      capturedAt,
    };
  }
}

export const redbubbleAdapter = new RedbubbleAdapter();
