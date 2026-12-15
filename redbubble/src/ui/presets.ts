export const CATEGORY_PRESETS: Array<{ label: string; url: string }> = [
  { label: 'T-Shirts (Trending)', url: 'https://www.redbubble.com/shop/t-shirts?iaCode=u-tees&sortOrder=trending' },
  { label: 'T-Shirts (Trending + Mature)', url: 'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true' },
  { label: 'All Departments (Trending)', url: 'https://www.redbubble.com/shop?iaCode=all-departments&sortOrder=trending' },
  { label: 'Stickers (Trending)', url: 'https://www.redbubble.com/shop/stickers?iaCode=all-stickers&sortOrder=trending' },
  { label: 'Hoodies & Sweatshirts (Trending)', url: 'https://www.redbubble.com/shop/sweatshirts?iaCode=u-sweatshirts&sortOrder=trending' },
];

export const DEFAULT_TRENDING_URL = CATEGORY_PRESETS[0]!.url;
export const DEFAULT_CHECK_URL = CATEGORY_PRESETS[1]!.url;
