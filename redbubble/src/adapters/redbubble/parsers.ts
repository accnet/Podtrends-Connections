export interface ParsedProductUrl {
  workId: string;
  productType: string;
  urlVariantCode: string;
  cleanUrl: string;
  slugTitleFallback: string;
  slugArtistFallback: string;
}

export interface ParsedAccessibilityLabel {
  isAccessibilityLabel: boolean;
  title: string;
  artist: string;
  rawLabel: string;
}

const IA_CODE_CATEGORY_MAP: Record<string, string> = {
  'all-departments': 'all-departments',
  'u-clothing': 'clothing',
  'u-tees': 't-shirts',
  'u-sweatshirts': 'hoodies-sweatshirts',
  'all-stickers': 'stickers',
  'u-phone-cases': 'phone-cases',
  'u-wall-art': 'wall-art',
  'u-home-decor': 'home-decor',
  'u-accessories': 'accessories',
  'u-stationery': 'stationery-office',
  'u-gifts': 'gifts',
};

const LOCALE_TO_COUNTRY_MAP: Record<string, string> = {
  de: 'DE',
  fr: 'FR',
  es: 'ES',
  'es-es': 'ES',
  'en-gb': 'GB',
  'en-au': 'AU',
  'en-ca': 'CA',
  'en-us': 'US',
};

const CURRENCY_TO_COUNTRY_FALLBACK: Record<string, string> = {
  USD: 'US',
  CAD: 'CA',
  AUD: 'AU',
  GBP: 'GB',
  NZD: 'NZ',
  JPY: 'JP',
  CHF: 'CH',
  SEK: 'SE',
  PLN: 'PL',
  MXN: 'MX',
  SGD: 'SG',
};

const CANONICAL_PRODUCT_TYPE_ALIASES: Record<string, string> = {
  camiseta: 't-shirt',
  't-shirts': 't-shirt',
  pegatina: 'sticker',
  autocollant: 'sticker',
  aufkleber: 'sticker',
  sudadera: 'hoodie',
  sweatshirt: 'sweatshirt',
};

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function normalizeProductTypeSlug(rawType: string): string {
  const cleaned = safeDecode(rawType).trim().toLowerCase();
  if (!cleaned) return '';
  return CANONICAL_PRODUCT_TYPE_ALIASES[cleaned] ?? cleaned;
}

/**
 * Parses Redbubble product/work URLs across all verified marketplace layouts:
 * 1. /([locale]/)?i/<product-type>/<slug>/<workId>/<variantCode>  (Modern 2025/2026 slash-variant format, e.g. /186505468/lrcw)
 * 2. /([locale]/)?i/<product-type>/<slug>/<workId>(.<variantCode>)? (Dot-variant format, e.g. /12345678.IJ6L0)
 * 3. /([locale]/)?i/<product-type>/<workId>/<variantCode> or /<workId>(.<variantCode>)? (No-slug format)
 * 4. /([locale]/)?i/<product-type>/<slug>.<workId>.<variantCode> (Legacy dot-separated slug)
 * 5. /([locale]/)?shop/ap/<workId> or /shop/p/<workId>
 * 6. /([locale]/)?people/<artist>/works/<workId>(-<slug>)?
 */
export function parseRedbubbleProductUrl(
  rawHref: string,
  baseOrigin = 'https://www.redbubble.com',
): ParsedProductUrl | null {
  if (!rawHref) return null;

  let url: URL;
  try {
    url = new URL(rawHref, baseOrigin);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase();
  if (host !== 'redbubble.com' && !host.endsWith('.redbubble.com')) {
    return null;
  }

  const cleanUrl = `${url.origin}${url.pathname}`;
  const normalizedPath = url.pathname.replace(
    /^\/[a-z]{2}(?:-[a-z]{2,3})?(?=\/(?:i|shop|people)\/)/i,
    '',
  );

  // Route family A: /i/<product-type>/...
  if (/^\/i\//i.test(normalizedPath)) {
    const parts = normalizedPath.split('/').filter(Boolean); // ['i', productType, ...rest]
    if (parts.length >= 3) {
      const productType = normalizeProductTypeSlug(parts[1]!);
      const lastSeg = safeDecode(parts[parts.length - 1]!);
      const secondLastSeg =
        parts.length >= 4 ? safeDecode(parts[parts.length - 2]!) : '';

      // Case A1 (Modern slash-variant): /i/<product-type>/[<slug>/]<workId>/<variantCode>
      // e.g. /i/t-shirt/Joseph-Zada-by-StickWithVibe/186515142/rh5j
      if (
        /^\d{4,}$/.test(secondLastSeg) &&
        /^[A-Za-z0-9_-]{2,16}$/.test(lastSeg) &&
        !/^\d+$/.test(lastSeg)
      ) {
        const slugRaw =
          parts.length >= 5
            ? parts
                .slice(2, parts.length - 2)
                .map(safeDecode)
                .join(' ')
            : '';
        const { title, artist } = parseSlugTitleAndArtist(slugRaw);
        return {
          workId: secondLastSeg,
          productType,
          urlVariantCode: lastSeg,
          cleanUrl,
          slugTitleFallback: title,
          slugArtistFallback: artist,
        };
      }

      // Case A2 (Dot-variant or bare workId at end): /i/<product-type>/[<slug>/]<workId>(.<variantCode>)?
      const idAtStartOfLast = lastSeg.match(/^(\d{4,})(?:\.([A-Za-z0-9_.-]+))?$/);
      if (idAtStartOfLast) {
        const workId = idAtStartOfLast[1]!;
        const urlVariantCode = idAtStartOfLast[2] ?? '';
        const slugRaw =
          parts.length >= 4
            ? parts
                .slice(2, parts.length - 1)
                .map(safeDecode)
                .join(' ')
            : '';
        const { title, artist } = parseSlugTitleAndArtist(slugRaw);
        return {
          workId,
          productType,
          urlVariantCode,
          cleanUrl,
          slugTitleFallback: title,
          slugArtistFallback: artist,
        };
      }

      // Case A3 (Dot-separated slug): /i/<product-type>/<slug>.<workId>.<variantCode>
      const dotSeparated = lastSeg.match(/^(.+?)\.(\d{4,})(?:\.([A-Za-z0-9_-]+))?$/);
      if (dotSeparated) {
        const rawSlug = dotSeparated[1]!;
        const workId = dotSeparated[2]!;
        const urlVariantCode = dotSeparated[3] ?? '';
        const { title, artist } = parseSlugTitleAndArtist(rawSlug);
        return {
          workId,
          productType,
          urlVariantCode,
          cleanUrl,
          slugTitleFallback: title,
          slugArtistFallback: artist,
        };
      }
    }
  }

  // Route family B: /shop/ap/<workId> or /shop/p/<workId>
  const apMatch = normalizedPath.match(
    /^\/shop\/(?:ap|p)\/(\d{4,})(?:-[^/]*)?(?:\/.*)?$/i,
  );
  if (apMatch) {
    const pParam = url.searchParams.get('p')?.trim().toLowerCase();
    return {
      workId: apMatch[1]!,
      productType: pParam ? normalizeProductTypeSlug(pParam) : 'artwork',
      urlVariantCode: '',
      cleanUrl,
      slugTitleFallback: '',
      slugArtistFallback: '',
    };
  }

  // Route family C: /people/<artist>/works/<workId>(-<slug>)?
  const worksMatch = normalizedPath.match(
    /^\/people\/([^/]+)\/works\/(\d{4,})(?:-([^/]+))?\/?$/i,
  );
  if (worksMatch) {
    const artist = safeDecode(worksMatch[1]!);
    const workId = worksMatch[2]!;
    const rawTitle = worksMatch[3]
      ? safeDecode(worksMatch[3]).replace(/-/g, ' ').trim()
      : '';
    const pParam = url.searchParams.get('p')?.trim().toLowerCase();
    return {
      workId,
      productType: pParam ? normalizeProductTypeSlug(pParam) : 'artwork',
      urlVariantCode: '',
      cleanUrl,
      slugTitleFallback: rawTitle,
      slugArtistFallback: artist,
    };
  }

  return null;
}

function parseSlugTitleAndArtist(slug: string): { title: string; artist: string } {
  if (!slug) return { title: '', artist: '' };

  if (slug.startsWith('-by-') || slug.toLowerCase().startsWith('by-')) {
    const prefixLen = slug.startsWith('-by-') ? 4 : 3;
    return {
      title: '',
      artist: slug.slice(prefixLen).trim(),
    };
  }

  const byIdx = slug.lastIndexOf('-by-');
  if (byIdx >= 0) {
    const rawTitle = slug.slice(0, byIdx).replace(/-/g, ' ').trim();
    const rawArtist = slug.slice(byIdx + 4).trim();
    return { title: rawTitle, artist: rawArtist };
  }
  return {
    title: slug.replace(/-/g, ' ').trim(),
    artist: '',
  };
}

/**
 * Parses Redbubble's accessibility preview label format:
 * "Item preview, <Title> designed and sold by <Artist>."
 * Preserves titles containing commas, quotes, or the word "designed",
 * and strips only the trailing sentence period from the artist display name.
 */
export function parseRedbubbleAccessibilityLabel(
  rawText: string | null | undefined,
): ParsedAccessibilityLabel {
  const rawLabel = (rawText ?? '').trim();
  if (!rawLabel) {
    return {
      isAccessibilityLabel: false,
      title: '',
      artist: '',
      rawLabel: '',
    };
  }

  const prefixRegex = /^(?:Item preview|Vista previa del artículo| Aperçu de l'article|Artikelvorschau),\s*/i;
  const hasPreviewPrefix = prefixRegex.test(rawLabel);
  const withoutPrefix = rawLabel.replace(prefixRegex, '');

  const markerMatchers = [
    ' designed and sold by ',
    ' diseñado y vendido por ',
    ' conçu et vendu par ',
    ' entworfen und verkauft von ',
  ];

  const lowerBody = withoutPrefix.toLowerCase();
  for (const marker of markerMatchers) {
    const idx = lowerBody.lastIndexOf(marker);
    if (idx > 0) {
      const cleanTitle = withoutPrefix.slice(0, idx).trim();
      let cleanArtist = withoutPrefix.slice(idx + marker.length).trim();
      if (cleanArtist.endsWith('.')) {
        cleanArtist = cleanArtist.slice(0, -1).trim();
      }
      return {
        isAccessibilityLabel: true,
        title: cleanTitle,
        artist: cleanArtist,
        rawLabel,
      };
    }
  }

  if (hasPreviewPrefix) {
    return {
      isAccessibilityLabel: true,
      title: withoutPrefix.replace(/\.$/, '').trim(),
      artist: '',
      rawLabel,
    };
  }

  return {
    isAccessibilityLabel: false,
    title: rawLabel,
    artist: '',
    rawLabel,
  };
}

/**
 * Extracts verified product_variant from Redbubble CDN image URL structures:
 * - .../ssrco,<product_variant>,... (e.g. classic_tee, essential_tee, oversize_tee, premium_tee, active_tshirt, boxy_tee, etc.)
 * - .../st,(small|medium|large),... (e.g. sticker_small)
 * - .../(papergc|poster|fposter|canvas|throw_pillow|mug),...
 * Returns "" if image URL structure is not a verified Redbubble variant path.
 */
export function extractProductVariantFromImageUrl(imageUrl: string): string {
  if (!imageUrl || !/redbubble\.net\/image\./i.test(imageUrl)) {
    return '';
  }

  try {
    const u = new URL(imageUrl);
    const segments = u.pathname.split('/').filter(Boolean);
    // Expected: ['image.<assetId>.<workSuffix>', '<renderSpec>.jpg']
    const specSegment = segments[1];
    if (!specSegment) return '';

    // 1. Standard Redbubble apparel/merch renderer: ssrco,<variant>,...
    const ssrcoMatch = specSegment.match(/^ssrco,([a-z0-9_]+),/i);
    if (ssrcoMatch?.[1]) {
      return ssrcoMatch[1].toLowerCase();
    }

    // 2. Sticker renderer: st,<size>,...
    const stickerMatch = specSegment.match(/^st,(small|medium|large|extra_large),/i);
    if (stickerMatch?.[1]) {
      return `sticker_${stickerMatch[1].toLowerCase()}`;
    }

    // 3. Flat print / wall art renderer prefixes
    const printMatch = specSegment.match(
      /^(papergc|fposter|poster|canvas|mposter| postcards|art_board),/i,
    );
    if (printMatch?.[1]) {
      return printMatch[1].trim().toLowerCase();
    }
  } catch {
    return '';
  }

  return '';
}

export interface ParsedPrice {
  price: number | null;
  currency: string;
}

export function parsePriceAndCurrency(
  rawText: string,
  fallbackCurrency = '',
): ParsedPrice {
  if (!rawText) {
    return { price: null, currency: fallbackCurrency };
  }

  const text = rawText.replace(/\u00A0/g, ' ').trim();

  let currency = fallbackCurrency;
  if (/\bUS\$|USD\b/i.test(text)) currency = 'USD';
  else if (/CA\$|C\$|\bCAD\b/i.test(text)) currency = 'CAD';
  else if (/AU\$|A\$|\bAUD\b/i.test(text)) currency = 'AUD';
  else if (/NZ\$|\bNZD\b/i.test(text)) currency = 'NZD';
  else if (/MX\$|\bMXN\b/i.test(text)) currency = 'MXN';
  else if (/S\$|\bSGD\b/i.test(text)) currency = 'SGD';
  else if (/£|\bGBP\b/i.test(text)) currency = 'GBP';
  else if (/€|\bEUR\b/i.test(text)) currency = 'EUR';
  else if (/¥|\bJPY\b/i.test(text)) currency = 'JPY';
  else if (/\bCHF\b/i.test(text)) currency = 'CHF';
  else if (/\bSEK\b/i.test(text)) currency = 'SEK';
  else if (/zł|\bPLN\b/i.test(text)) currency = 'PLN';
  else if (/\$/.test(text)) currency = fallbackCurrency || 'USD';

  const numMatch = text.match(
    /(\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})|\d+(?:[.,]\d{1,2})?)/,
  );
  if (!numMatch) {
    return { price: null, currency };
  }

  const rawNum = numMatch[1]!.replace(/\s/g, '');
  let normalized = rawNum;

  const lastComma = rawNum.lastIndexOf(',');
  const lastDot = rawNum.lastIndexOf('.');

  if (lastComma > -1 && lastDot > -1) {
    if (lastComma > lastDot) {
      normalized = rawNum.replace(/\./g, '').replace(',', '.');
    } else {
      normalized = rawNum.replace(/,/g, '');
    }
  } else if (lastComma > -1) {
    const decimals = rawNum.length - lastComma - 1;
    if (decimals === 1 || decimals === 2) {
      normalized = rawNum.replace(',', '.');
    } else {
      normalized = rawNum.replace(/,/g, '');
    }
  }

  const parsed = Number.parseFloat(normalized);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { price: null, currency };
  }

  return {
    price: Math.round(parsed * 100) / 100,
    currency,
  };
}

export function normalizeSortType(rawSort: string): string {
  const s = rawSort.trim().toLowerCase();
  if (!s) return '';
  if (s.includes('trend') || s === 'hot') return 'trending';
  if (s.includes('top') || s.includes('best') || s.includes('sell')) return 'top-selling';
  if (s.includes('new') || s.includes('recent')) return 'newest';
  if (s.includes('relevan')) return 'relevant';
  return s.replace(/\s+/g, '-');
}

export function extractCategoryAndQueryFromUrl(url: URL): {
  category: string;
  query: string;
  localeCountryHint: string;
} {
  const params = url.searchParams;
  const iaCode = params.get('iaCode')?.trim().toLowerCase() ?? '';
  const queryParam = params.get('query')?.trim() ?? '';

  const segments = url.pathname
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);

  let localeCountryHint = '';
  if (segments[0] && LOCALE_TO_COUNTRY_MAP[segments[0].toLowerCase()]) {
    localeCountryHint = LOCALE_TO_COUNTRY_MAP[segments[0].toLowerCase()]!;
    segments.shift();
  }

  let pathSlug = '';
  if (segments[0]?.toLowerCase() === 'shop' && segments[1]) {
    pathSlug = safeDecode(segments[1]).replace(/\+/g, ' ').trim();
  } else if (segments[0]?.toLowerCase() === 'g' && segments[1]) {
    pathSlug = safeDecode(segments[1]).trim();
  }

  let category = '';
  if (iaCode) {
    category = IA_CODE_CATEGORY_MAP[iaCode] ?? iaCode;
  }

  let query = queryParam;
  if (pathSlug) {
    const slugNormalized = pathSlug.toLowerCase().replace(/\s+/g, '-');
    if (!category) {
      category = slugNormalized;
    } else if (!query) {
      query = pathSlug;
    }
  }

  if (!category) {
    category = 'all-departments';
  }

  return { category, query, localeCountryHint };
}

export function inferCountryFromCurrency(currency: string): string {
  return CURRENCY_TO_COUNTRY_FALLBACK[currency.toUpperCase()] ?? '';
}

export function extractBestImageUrl(
  img: HTMLImageElement | null,
  baseOrigin = 'https://www.redbubble.com',
): string {
  if (!img) return '';

  const candidates = [
    img.getAttribute('src'),
    img.getAttribute('data-src'),
    parseFirstSrcsetUrl(img.getAttribute('srcset')),
    parseFirstSrcsetUrl(img.getAttribute('data-srcset')),
  ];

  const picture = img.closest('picture');
  if (picture) {
    const sourceEl = picture.querySelector('source[srcset], source[data-srcset]');
    if (sourceEl) {
      candidates.push(
        parseFirstSrcsetUrl(
          sourceEl.getAttribute('srcset') || sourceEl.getAttribute('data-srcset'),
        ),
      );
    }
  }

  for (const c of candidates) {
    if (!c) continue;
    const trimmed = c.trim();
    if (
      !trimmed ||
      trimmed.startsWith('data:image/gif') ||
      trimmed.startsWith('data:image/svg') ||
      trimmed.startsWith('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAE')
    ) {
      continue;
    }
    try {
      return new URL(trimmed, baseOrigin).href;
    } catch {
      continue;
    }
  }

  return '';
}

function parseFirstSrcsetUrl(srcset: string | null): string | null {
  if (!srcset) return null;
  const trimmed = srcset.trim();
  if (!trimmed) return null;

  const entries = trimmed
    .split(/(?<=\s\d+(?:\.\d+)?[wx])\s*,\s*|\s*,\s+(?=(?:https?:)?\/\/|\/)/i)
    .map((entry) => entry.trim().split(/\s+/)[0])
    .filter((u): u is string => Boolean(u));

  if (entries.length === 0) return null;
  return entries[entries.length - 1] ?? entries[0] ?? null;
}

/**
 * Fallback extractor when an anchor wraps a Redbubble CDN artwork image (ih0/ih1.redbubble.net/image.<id>...)
 * on an unfamiliar link path. Always checks URL `/i/<type>/` first for product_type normalization.
 */
export function parseFallbackCardFromImageAndHref(
  rawHref: string,
  imageUrl: string,
  baseOrigin = 'https://www.redbubble.com',
): ParsedProductUrl | null {
  if (!rawHref || !imageUrl) return null;
  let url: URL;
  try {
    url = new URL(rawHref, baseOrigin);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== 'redbubble.com' && !host.endsWith('.redbubble.com')) {
    return null;
  }

  const p = url.pathname.toLowerCase();
  if (
    p === '/' ||
    p === '/shop' ||
    p === '/shop/' ||
    p === '/shop/trends' ||
    p.startsWith('/g/') ||
    /^\/people\/[^/]+\/shop\/?$/.test(p)
  ) {
    return null;
  }

  const pathIdMatch = url.pathname.match(/\/(\d{5,})(?:[./-]|$)/);
  const imgIdMatch = imageUrl.match(/redbubble\.net\/image\.(\d{5,})/i);
  const workId = pathIdMatch?.[1] ?? imgIdMatch?.[1];
  if (!workId) return null;

  // Normalize product_type from URL /i/<product_type>/ first if present!
  const normalizedPath = url.pathname.replace(
    /^\/[a-z]{2}(?:-[a-z]{2,3})?(?=\/i\/)/i,
    '',
  );
  const urlTypeMatch = normalizedPath.match(/^\/i\/([^/]+)\//i);
  let productType = urlTypeMatch?.[1]
    ? normalizeProductTypeSlug(urlTypeMatch[1])
    : '';

  if (!productType) {
    const variant = extractProductVariantFromImageUrl(imageUrl);
    if (variant.endsWith('_tee') || variant.endsWith('_tshirt')) {
      productType = 't-shirt';
    } else if (variant.startsWith('sticker_')) {
      productType = 'sticker';
    } else if (variant.includes('hoodie')) {
      productType = 'hoodie';
    } else if (variant === 'poster' || variant === 'fposter' || variant === 'papergc') {
      productType = 'poster';
    } else {
      productType = 'product';
    }
  }

  return {
    workId,
    productType,
    urlVariantCode: '',
    cleanUrl: `${url.origin}${url.pathname}`,
    slugTitleFallback: '',
    slugArtistFallback: '',
  };
}
