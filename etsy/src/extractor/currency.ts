const SYMBOLS: Record<string, string> = {
  $: 'USD', US$: 'USD', '€': 'EUR', '£': 'GBP', CA$: 'CAD', AU$: 'AUD', NZ$: 'NZD', HK$: 'HKD', S$: 'SGD', R$: 'BRL', MX$: 'MXN',
  '₫': 'VND', Đ: 'VND', '₹': 'INR', '₪': 'ILS', '₺': 'TRY', '₱': 'PHP', '₩': 'KRW', '฿': 'THB', '¥': 'JPY', ZŁ: 'PLN', RP: 'IDR', RM: 'MYR',
};

/** The currency code of a price's symbol. Null when it is not known: a guess would label the price wrongly. */
export function currencyOf(symbolOrCode: string): string | null {
  const s = symbolOrCode.trim().toUpperCase();
  return SYMBOLS[s] ?? (/^[A-Z]{3}$/.test(s) ? s : null);
}

/** Etsy shows ads for the region of the viewer. Only the US market has one sure currency to check. */
const MARKET_CURRENCY: Record<string, string> = { US: 'USD' };

/** A price that shows the page was made for another region than `market`, or null. One odd card is not enough: most must differ. */
export function foreignPrice(market: string, priceTexts: Array<string | null | undefined>): string | null {
  const expected = MARKET_CURRENCY[market.toUpperCase()];
  const prices = priceTexts.filter((text): text is string => Boolean(text));
  if (!expected) return null;
  const foreign = prices.filter((text) => currencyOf(text.replace(/[\d\s.,]+/g, '')) !== expected);
  return foreign.length * 2 > prices.length ? foreign[0]! : null;
}
