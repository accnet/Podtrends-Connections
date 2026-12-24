/**
 * Amazon US Product Detail Page Parser (V1 — Data Contract First).
 *
 * Mirrors `apps/crawler/app/detail_parser.py` & `apps/crawler/app/crawl_details.py`
 * of `accnet/merch-research`:
 *  - `confirmed_asin` (for cross-ASIN verification)
 *  - `date_first_available` (ISO `YYYY-MM-DD`)
 *  - `bsr_rank` (primary BSR integer > 0)
 *  - `bsr_category` (primary BSR category string)
 *  - `sub_bsrs` (`[{ category: string, rank: integer }]`)
 *  - `image_url` (`_extract_primary_image`: `data-old-hires` -> max `w*h` dynamic image -> `src`)
 *  - `artwork_url` (`_extract_artwork_image` + `_normalize_artwork_url`: ONLY valid `.png` on
 *    `https://m.media-amazon.com/images/I/...`, extracting raw Merch layer from `_CLa|w,h|<id>.png|`)
 *  - `rating` (`null` whenever `review_count` is `null` or `<= 0` per Migration 061)
 *  - `review_count`
 *
 * Explicitly omits unused fields (`parentAsin`, `brand`, `productType`, `categoryHierarchy`,
 * `hiResImageUrls`, `price`, `descriptions`, `variations`) and never retains raw HTML.
 */

import { AMAZON_MEDIA_HOST, FIELD_STATUS } from '../constants.js';
import { normalizeAsin } from '../models.js';
import { detectAccessRestriction } from './access-detector.js';

const ARTWORK_SEGMENT_RE = /\|\d+,\d+\|([A-Za-z0-9_+\-]+\.png)\|/i;
const DIRECT_ARTWORK_PNG_RE = /\/images\/I\/([A-Za-z0-9_+\-]+\.png)/i;
const CANONICAL_ARTWORK_PATH_RE = /^\/images\/I\/[A-Za-z0-9_+\-]+\.png$/i;

const DOG_PAGE_PATTERNS = [
  'dogs of amazon',
  "looking for something that isn't here?",
  "sorry! we couldn't find that page",
  'not a functioning page on our site',
  'page not found',
];

const MONTH_MAP = Object.freeze({
  january: '01',
  jan: '01',
  february: '02',
  feb: '02',
  march: '03',
  mar: '03',
  april: '04',
  apr: '04',
  may: '05',
  june: '06',
  jun: '06',
  july: '07',
  jul: '07',
  august: '08',
  aug: '08',
  september: '09',
  sep: '09',
  sept: '09',
  october: '10',
  oct: '10',
  november: '11',
  nov: '11',
  december: '12',
  dec: '12',
});

function cleanText(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/[\u200E\u200F\u202A-\u202E\u00A0]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseDateToIso(rawDate) {
  if (!rawDate) return null;
  const cleaned = cleanText(rawDate);
  if (/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) {
    return cleaned;
  }
  const mdy = cleaned.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (mdy) {
    const mm = MONTH_MAP[mdy[1].toLowerCase()];
    if (mm) return `${mdy[3]}-${mm}-${mdy[2].padStart(2, '0')}`;
  }
  const dmy = cleaned.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (dmy) {
    const mm = MONTH_MAP[dmy[2].toLowerCase()];
    if (mm) return `${dmy[3]}-${mm}-${dmy[1].padStart(2, '0')}`;
  }
  return null;
}

/**
 * Exact port of `apps/crawler/app/detail_parser.py :: _normalize_artwork_url`.
 * Never substitutes mockup `.jpg` or arbitrary resized URLs for `artwork_url`.
 */
export function normalizeArtworkUrl(value) {
  const normalized = String(value || '').trim().replace(/\\_/g, '_');
  if (!normalized) return null;

  let parsed;
  try {
    parsed = new URL(normalized);
  } catch (_) {
    return null;
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== AMAZON_MEDIA_HOST ||
    !parsed.pathname.startsWith('/images/I/')
  ) {
    return null;
  }

  let decoded = normalized;
  try {
    decoded = decodeURIComponent(normalized);
  } catch (_) {
    decoded = normalized;
  }

  const segMatch = decoded.match(ARTWORK_SEGMENT_RE);
  if (segMatch) {
    return `https://${AMAZON_MEDIA_HOST}/images/I/${segMatch[1]}`;
  }

  const directMatch = decoded.match(DIRECT_ARTWORK_PNG_RE);
  if (directMatch) {
    return `https://${AMAZON_MEDIA_HOST}/images/I/${directMatch[1]}`;
  }

  if (CANONICAL_ARTWORK_PATH_RE.test(parsed.pathname) && !parsed.search && !parsed.hash) {
    return `https://${AMAZON_MEDIA_HOST}${parsed.pathname}`;
  }

  return null;
}

/**
 * Exact port of `_extract_primary_image` & `_extract_artwork_image` from `detail_parser.py`.
 */
export function extractPrimaryAndArtworkImages(doc, parserErrors = []) {
  const image =
    doc.querySelector('#landingImage') ||
    doc.querySelector('#imgTagWrapperId img') ||
    doc.querySelector('#imgBlkFront') ||
    doc.querySelector('#main-image');

  if (!image) {
    return {
      imageUrl: null,
      artworkUrl: null,
      imageStatus: FIELD_STATUS.NOT_PRESENT,
      artworkStatus: FIELD_STATUS.NOT_PRESENT,
    };
  }

  const oldHires = (image.getAttribute('data-old-hires') || '').trim();
  const dynamicAttr = (image.getAttribute('data-a-dynamic-image') || '').trim();
  const src = (image.getAttribute('src') || '').trim();

  let sortedDynamicUrls = [];
  if (dynamicAttr && dynamicAttr !== '{}') {
    try {
      const dynamicMap = JSON.parse(dynamicAttr);
      sortedDynamicUrls = Object.entries(dynamicMap)
        .filter(([u]) => typeof u === 'string' && u.trim().length > 0)
        .map(([u, dims]) => {
          const area =
            Array.isArray(dims) &&
            dims.length >= 2 &&
            typeof dims[0] === 'number' &&
            typeof dims[1] === 'number'
              ? dims[0] * dims[1]
              : 0;
          return { url: u.trim(), area };
        })
        .sort((a, b) => b.area - a.area)
        .map((item) => item.url);
    } catch (err) {
      parserErrors.push({
        field: 'image_url',
        reason: `Invalid JSON in data-a-dynamic-image: ${err.message}`,
      });
    }
  }

  // Primary `image_url` selection (`_extract_primary_image`)
  let imageUrl = null;
  if (oldHires && /^https?:\/\//i.test(oldHires)) {
    imageUrl = oldHires;
  } else if (sortedDynamicUrls.length > 0) {
    imageUrl = sortedDynamicUrls[0];
  } else if (src && /^https?:\/\//i.test(src)) {
    imageUrl = src;
  }

  // `artwork_url` selection (`_extract_artwork_image`)
  const candidates = [];
  if (oldHires) candidates.push(oldHires);
  candidates.push(...sortedDynamicUrls);
  if (src) candidates.push(src);

  let artworkUrl = null;
  for (const candidate of candidates) {
    const art = normalizeArtworkUrl(candidate);
    if (art) {
      artworkUrl = art;
      break;
    }
  }

  let imageStatus = FIELD_STATUS.NOT_PRESENT;
  if (imageUrl) {
    imageStatus = FIELD_STATUS.PRESENT;
  } else if (parserErrors.some((e) => e.field === 'image_url')) {
    imageStatus = FIELD_STATUS.PARSER_ERROR;
  }

  return {
    imageUrl,
    artworkUrl,
    imageStatus,
    artworkStatus: artworkUrl ? FIELD_STATUS.PRESENT : FIELD_STATUS.NOT_PRESENT,
  };
}

/**
 * Parses BSR text into `{ bsrRank, bsrCategory, subBsrs: [{ category, rank }] }`
 * matching `detail_parser.py :: _extract_bsr_data`.
 */
export function parseBsrBlockText(rawBsrText) {
  if (!rawBsrText) {
    return { bsrRank: null, bsrCategory: null, subBsrs: [] };
  }
  const text = cleanText(rawBsrText);
  const entries = [];
  const seen = new Set();

  const rx = /#\s*([\d,]+)\s+in\s+([^#()]+?)(?=\s*\(|\s*#\s*\d|$)/gi;
  let match;
  while ((match = rx.exec(text)) !== null) {
    const rank = Number.parseInt(match[1].replace(/,/g, ''), 10);
    const category = cleanText(match[2]).replace(/[;,.]+$/, '').trim();
    if (!Number.isNaN(rank) && rank > 0 && category) {
      const key = `${rank}::${category.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        entries.push({ category, rank });
      }
    }
  }

  if (entries.length === 0) {
    return { bsrRank: null, bsrCategory: null, subBsrs: [] };
  }

  const [primary, ...subs] = entries;
  return {
    bsrRank: primary.rank,
    bsrCategory: primary.category,
    subBsrs: subs,
  };
}

function extractBsrAndDateFirstAvailable(doc, parserErrors) {
  let rawDateText = null;
  let sawDateLabel = false;
  let sawBsrLabel = false;
  const bsrBlocks = [];

  // Method 1: `#detailBullets_feature_div` / `#detailBulletsWrapper_feature_div` & `#SalesRank`
  const salesRankEl = doc.querySelector('#SalesRank');
  if (salesRankEl) {
    sawBsrLabel = true;
    bsrBlocks.push(salesRankEl.textContent || '');
  }

  const bulletLis = doc.querySelectorAll(
    '#detailBulletsWrapper_feature_div li, #detailBullets_feature_div li, #detailBullets_expander li, .detail-bullet-list li'
  );
  for (const li of bulletLis) {
    const fullText = cleanText(li.textContent);
    if (/date first available/i.test(fullText) && !rawDateText) {
      sawDateLabel = true;
      const bold = li.querySelector('span.a-text-bold');
      if (bold && bold.nextElementSibling) {
        rawDateText = cleanText(bold.nextElementSibling.textContent);
      } else {
        const idx = fullText.indexOf(':');
        rawDateText = idx >= 0 ? cleanText(fullText.slice(idx + 1)) : '';
      }
    }
    if (/best sellers rank/i.test(fullText)) {
      sawBsrLabel = true;
      bsrBlocks.push(fullText);
    }
  }

  // Method 2: Product details tables (`#productDetails_detailBullets_sections1`, `#productDetails_techSpec_section_1`, `.prodDetTable`, `#prodDetails`)
  if (!rawDateText || bsrBlocks.length === 0) {
    const rows = doc.querySelectorAll(
      '#productDetails_detailBullets_sections1 tr, #productDetails_techSpec_section_1 tr, #productDetails_db_sections tr, .prodDetTable tr, #prodDetails tr'
    );
    for (const tr of rows) {
      const th = tr.querySelector('th');
      const td = tr.querySelector('td');
      if (!th || !td) continue;
      const thText = cleanText(th.textContent).toLowerCase();
      const tdText = cleanText(td.textContent);

      if (thText.includes('date first available') && !rawDateText) {
        sawDateLabel = true;
        rawDateText = tdText;
      }
      if (thText.includes('best sellers rank')) {
        sawBsrLabel = true;
        bsrBlocks.push(tdText);
      }
    }
  }

  // Method 3: `#centerCol` text scan fallback (matches `detail_parser.py` Method 3)
  if (!rawDateText || bsrBlocks.length === 0) {
    const center = doc.querySelector('#centerCol') || doc.body;
    const bodyText = center ? cleanText(center.textContent) : '';

    if (!rawDateText) {
      const dm = bodyText.match(/Date First Available\s*[:]\s*([A-Za-z]+\s+\d{1,2},?\s+\d{4})/i);
      if (dm) {
        sawDateLabel = true;
        rawDateText = dm[1];
      }
    }
    if (bsrBlocks.length === 0) {
      const bm = bodyText.match(/Best Sellers Rank[^#]*(#[\d,]+\s+in\s+[A-Za-z0-9 &,\-'/]+)/i);
      if (bm) {
        sawBsrLabel = true;
        bsrBlocks.push(bm[1]);
      }
    }
  }

  // Parse Date First Available to ISO YYYY-MM-DD
  let dateFirstAvailable = null;
  let dfaStatus = FIELD_STATUS.NOT_PRESENT;
  if (sawDateLabel) {
    dateFirstAvailable = parseDateToIso(rawDateText);
    if (dateFirstAvailable) {
      dfaStatus = FIELD_STATUS.PRESENT;
    } else {
      dfaStatus = FIELD_STATUS.PARSER_ERROR;
      parserErrors.push({
        field: 'date_first_available',
        reason: `Unparseable Date First Available value: "${String(rawDateText || '').slice(0, 40)}"`,
      });
    }
  }

  // Parse BSR primary + sub-BSRs
  let bsrRank = null;
  let bsrCategory = null;
  const subBsrs = [];
  const seenSubKeys = new Set();

  for (const block of bsrBlocks) {
    const parsed = parseBsrBlockText(block);
    if (parsed.bsrRank !== null && bsrRank === null) {
      bsrRank = parsed.bsrRank;
      bsrCategory = parsed.bsrCategory;
    }
    for (const sub of parsed.subBsrs) {
      const k = `${sub.rank}::${sub.category.toLowerCase()}`;
      if (!seenSubKeys.has(k)) {
        seenSubKeys.add(k);
        subBsrs.push(sub);
      }
    }
  }

  let bsrStatus = FIELD_STATUS.NOT_PRESENT;
  if (bsrRank !== null) {
    bsrStatus = FIELD_STATUS.PRESENT;
  } else if (sawBsrLabel) {
    bsrStatus = FIELD_STATUS.PARSER_ERROR;
    parserErrors.push({
      field: 'bsr_rank',
      reason: 'Found "Best Sellers Rank" label on page, but failed to parse "#<rank> in <category>"',
    });
  }

  return {
    dateFirstAvailable,
    dfaStatus,
    bsrRank,
    bsrCategory,
    subBsrs,
    bsrStatus,
    subBsrsStatus: subBsrs.length > 0 ? FIELD_STATUS.PRESENT : FIELD_STATUS.NOT_PRESENT,
  };
}

function extractConfirmedAsin(doc, parserErrors) {
  let specAsin = null;
  const bulletLis = doc.querySelectorAll('#detailBullets_feature_div li, .detail-bullet-list li');
  for (const li of bulletLis) {
    const txt = cleanText(li.textContent);
    const m = txt.match(/^ASIN\s*:\s*(\S+)/i);
    if (m) {
      specAsin = m[1];
      break;
    }
  }
  if (!specAsin) {
    const trs = doc.querySelectorAll(
      '#productDetails_detailBullets_sections1 tr, #productDetails_db_sections tr, #prodDetails tr'
    );
    for (const tr of trs) {
      const th = tr.querySelector('th');
      const td = tr.querySelector('td');
      if (th && td && cleanText(th.textContent).toLowerCase() === 'asin') {
        specAsin = cleanText(td.textContent);
        break;
      }
    }
  }

  const canonicalHref = doc.querySelector('link[rel="canonical"]')?.getAttribute('href') || '';
  const canonicalMatch = canonicalHref.match(/\/dp\/([A-Za-z0-9]{10})(?:[/?#]|$)/);

  const candidates = [
    doc.querySelector('input#ASIN')?.getAttribute('value'),
    doc.querySelector('input[name="ASIN"]')?.getAttribute('value'),
    doc.querySelector('input[name="ASIN.0"]')?.getAttribute('value'),
    doc.querySelector('#cerberus-data-metrics')?.getAttribute('data-asin'),
    doc.querySelector('#averageCustomerReviews')?.getAttribute('data-asin'),
    specAsin,
    canonicalMatch ? canonicalMatch[1] : null,
  ];

  let sawRawToken = false;
  for (const raw of candidates) {
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      sawRawToken = true;
      const valid = normalizeAsin(String(raw));
      if (valid) {
        return { value: valid, status: FIELD_STATUS.PRESENT };
      }
    }
  }

  if (sawRawToken) {
    parserErrors.push({
      field: 'confirmed_asin',
      reason: 'Found ASIN element on detail page, but value failed 10-char ASIN validation',
    });
    return { value: null, status: FIELD_STATUS.PARSER_ERROR };
  }
  return { value: null, status: FIELD_STATUS.NOT_PRESENT };
}

function extractDetailReviewsAndRating(doc) {
  let reviewCount = null;
  for (const sel of [
    '#acrCustomerReviewText',
    'span[data-hook="total-review-count"]',
    '#acrCustomerReviewLink',
    'a[href*="#customerReviews"]',
  ]) {
    const el = doc.querySelector(sel);
    if (el) {
      const txt = cleanText(el.textContent).replace(/,/g, '');
      const m = txt.match(/(\d+(?:\.\d+)?)\s*([KkMm])?/);
      if (m) {
        let num = Number.parseFloat(m[1]);
        const unit = (m[2] || '').toLowerCase();
        if (unit === 'k') num *= 1000;
        else if (unit === 'm') num *= 1000000;
        if (!Number.isNaN(num) && num >= 0) {
          reviewCount = Math.trunc(num);
          break;
        }
      }
    }
  }

  let rating = null;
  for (const sel of [
    '#acrPopover span.a-icon-alt',
    '#averageCustomerReviews span.a-icon-alt',
    '#reviewsMedley [data-hook="rating-out-of-text"]',
    'span[data-hook="rating-out-of-text"]',
  ]) {
    const el = doc.querySelector(sel);
    if (el) {
      const txt = cleanText(el.textContent);
      const m = txt.match(/([\d.]+)\s*(?:out of\s*5|de\s*5|\/5)/i);
      if (m) {
        const val = Number.parseFloat(m[1]);
        if (!Number.isNaN(val) && val >= 0 && val <= 5) {
          rating = Math.round(val * 10) / 10;
          break;
        }
      }
    }
  }

  // Exact rule from `detail_parser.py` & Migration 061:
  // If `review_count` is missing or <= 0, any extracted rating is spurious!
  if (reviewCount === null || reviewCount <= 0) {
    rating = null;
  }

  return {
    rating,
    reviewCount,
    ratingStatus: rating !== null ? FIELD_STATUS.PRESENT : FIELD_STATUS.NOT_PRESENT,
    reviewCountStatus: reviewCount !== null ? FIELD_STATUS.PRESENT : FIELD_STATUS.NOT_PRESENT,
  };
}

function detectSoft404DogPage(doc, htmlString = '') {
  const sample = (
    (doc.title || '') +
    ' ' +
    (doc.body ? (doc.body.textContent || '').slice(0, 6000) : String(htmlString).slice(0, 12000))
  ).toLowerCase();
  if (doc.querySelector('img[alt*="Dogs of Amazon"]')) return true;
  return DOG_PAGE_PATTERNS.some((pat) => sample.includes(pat));
}

/**
 * Parses an Amazon US Product Detail HTML Document strictly according to the V1 Best Sale Contract.
 */
export function parseProductDetailDocument(doc, htmlString = '', options = {}) {
  const accessCheck = detectAccessRestriction({
    httpStatus: options.httpStatus ?? 200,
    url: options.url || '',
    html: htmlString,
    doc,
  });

  if (accessCheck.restricted) {
    return {
      ok: false,
      restricted: true,
      isDogPage: false,
      hasSubstantiveData: false,
      accessSignal: accessCheck.signal,
      errorReason: accessCheck.reason,
      confirmed_asin: null,
      title: null,
      date_first_available: null,
      bsr_rank: null,
      bsr_category: null,
      sub_bsrs: [],
      image_url: null,
      artwork_url: null,
      rating: null,
      review_count: null,
      fieldStatuses: {},
      parserErrors: [],
    };
  }

  const parserErrors = [];
  const titleEl = doc.querySelector('#productTitle, h1#title span');
  const detailTitle = titleEl ? cleanText(titleEl.textContent) || null : null;

  const confirmedAsinRes = extractConfirmedAsin(doc, parserErrors);
  const bsrAndDateRes = extractBsrAndDateFirstAvailable(doc, parserErrors);
  const imagesRes = extractPrimaryAndArtworkImages(doc, parserErrors);
  const reviewsRes = extractDetailReviewsAndRating(doc);

  const isDogPage = detectSoft404DogPage(doc, htmlString);
  const hasSubstantiveData = Boolean(
    bsrAndDateRes.dateFirstAvailable || bsrAndDateRes.bsrRank || imagesRes.artworkUrl
  );

  return {
    ok: true,
    restricted: false,
    isDogPage,
    hasSubstantiveData,
    accessSignal: null,
    errorReason: null,
    confirmed_asin: confirmedAsinRes.value,
    title: detailTitle,
    date_first_available: bsrAndDateRes.dateFirstAvailable,
    bsr_rank: bsrAndDateRes.bsrRank,
    bsr_category: bsrAndDateRes.bsrCategory,
    sub_bsrs: bsrAndDateRes.subBsrs,
    image_url: imagesRes.imageUrl,
    artwork_url: imagesRes.artworkUrl,
    rating: reviewsRes.rating,
    review_count: reviewsRes.reviewCount,
    fieldStatuses: {
      confirmed_asin: confirmedAsinRes.status,
      date_first_available: bsrAndDateRes.dfaStatus,
      bsr_rank: bsrAndDateRes.bsrStatus,
      sub_bsrs: bsrAndDateRes.subBsrsStatus,
      image_url: imagesRes.imageStatus,
      artwork_url: imagesRes.artworkStatus,
      rating: reviewsRes.ratingStatus,
      review_count: reviewsRes.reviewCountStatus,
    },
    parserErrors,
  };
}
