"""
Multi-layout realistic Amazon US Search, Best Sellers Category, and POD Product Detail HTML generator.
Produces authentic DOM structures across 5 distinct Amazon layouts + challenge/error pages,
aligned with V1 Best Sale Data Contract testing (Merch composite PNG artwork layers, .jpg mockups,
delivery zipcode header, generic title alt-enrichment, and Migration 061 phantom-rating edge cases).
"""

from __future__ import annotations
import html
import json


POD_CATALOG_TYPES = [
    ("T-Shirts", "ORCA_SHIRT", ["Clothing, Shoes & Jewelry", "Novelty & More", "Clothing", "Novelty", "Men", "Shirts", "T-Shirts"], "Men's Novelty T-Shirts"),
    ("Pullover Hoodies", "SWEATSHIRT", ["Clothing, Shoes & Jewelry", "Novelty & More", "Clothing", "Novelty", "Unisex", "Hoodies", "Pullover Hoodies"], "Novelty Hoodies"),
    ("Coffee Mugs", "DRINKING_CUP", ["Home & Kitchen", "Kitchen & Dining", "Dining & Entertaining", "Novelty", "Drinkware", "Coffee Mugs"], "Novelty Coffee Mugs"),
    ("Cell Phone Grips", "CELLULAR_PHONE_GRIP", ["Cell Phones & Accessories", "Accessories", "Stands & Grips", "Cell Phone Grips"], "Cell Phone Grips"),
    ("Tote Bags", "TOTE_BAG", ["Clothing, Shoes & Jewelry", "Women", "Handbags & Wallets", "Tote Bags"], "Women's Tote Bags"),
]

BRANDS = [
    "Retro Cat Apparel Co",
    "Pixel Sunset Studio",
    "Mountain Trail POD",
    "Sarcastic Coffee Club",
    "Vintage National Parks Merch",
]


def index_to_asin(idx: int) -> str:
    """Deterministic valid 10-char alphanumeric ASIN (e.g., B0POD00001)."""
    return f"B0POD{idx:05d}"


def asin_to_index(asin: str) -> int:
    if asin.startswith("B0POD") and asin[5:].isdigit():
        return int(asin[5:])
    acc = 0
    for ch in asin:
        acc = (acc * 31 + ord(ch)) % 99999
    return max(1, acc)


def build_search_page_html(
    *,
    base_url: str,
    keyword: str = "retro cat shirt",
    category: str = "Clothing, Shoes & Jewelry",
    page: int = 1,
    max_pages: int = 5,
    per_page_unique: int = 20,
    sponsored_duplicates: int = 4,
    repeat_page_1_abnormally: bool = False,
    repeated_pages: tuple[int, ...] = (),
    detail_origins: list[str] | None = None,
    serp_path: str = "/s",
    sort: str = "exact-aware-popularity-rank",
    zipcode_label: str = "Coalinga 93210",
) -> str:
    """
    Generates an authentic Amazon US `/s` Best Sale / Search Results page with:
      - `#glow-ingress-line2` delivery zipcode header (`Coalinga 93210`)
      - `per_page_unique` organic listings (including generic `<h2>T-Shirt</h2>` enriched via `img[alt]`
        and 0-review phantom-rating cards)
      - `sponsored_duplicates` sponsored cards (repeating top ASINs to test session deduplication + multi-position tracking)
      - 2 invalid promo/banner cards (empty or malformed ASIN) to test parser filtering
      - Realistic pagination bar (`a.s-pagination-next` or `.s-pagination-disabled` on final page)
    """
    # `repeated_pages` show page 1's products again while the pagination bar goes on (Amazon does this now and then).
    repeats = page > 1 and (repeat_page_1_abnormally or page in repeated_pages)
    effective_page = 1 if repeats else page
    start_idx = (effective_page - 1) * per_page_unique + 1

    cards_html: list[str] = []

    # Invalid non-product banner #1 (empty data-asin)
    cards_html.append(
        '<div class="s-result-item s-widget" data-asin="">'
        '<div class="sg-col-inner"><span>Editorial Banner — Summer POD Trends</span></div></div>'
    )

    # Sponsored slots at top of page (repeating ASINs 1..sponsored_duplicates from catalog)
    for sp_i in range(1, sponsored_duplicates + 1):
        asin = index_to_asin(sp_i)
        brand = BRANDS[sp_i % len(BRANDS)]
        ptype, _, _, _ = POD_CATALOG_TYPES[sp_i % len(POD_CATALOG_TYPES)]
        title = f"Vintage {keyword.title()} Funny Graphic {ptype} #{sp_i}"
        price_whole = 17 + (sp_i % 9)
        rating = round(4.2 + (sp_i % 8) * 0.1, 1)
        reviews = 120 + sp_i * 37
        bought_badge = f"{(sp_i * 100)}+ bought in past month"

        link_prefix = detail_origins[sp_i % len(detail_origins)] if detail_origins else ""
        cards_html.append(f"""
        <div data-asin="{asin}" data-index="{sp_i}" data-component-type="s-search-result" class="s-result-item AdHolder sg-col-4-of-24">
          <div class="sg-col-inner">
            <span class="puis-sponsored-label-text">Sponsored</span>
            <div class="s-product-image-container">
              <img class="s-image" src="{base_url}/images/I/{asin}_thumb.jpg" alt="{html.escape(title)}">
            </div>
            <div data-cy="title-recipe">
              <div class="a-row a-size-base a-color-secondary"><h2 class="a-size-mini s-line-clamp-1"><span>{html.escape(brand)}</span></h2></div>
              <a class="a-link-normal s-underline-text" href="{link_prefix}/sspa/click?ie=UTF8&amp;spc=MTo1&amp;url=%2Fdp%2F{asin}%2Fref%3Dsr_sp_{sp_i}">
                <h2><span class="a-size-base-plus a-color-base a-text-normal">{html.escape(title)}</span></h2>
              </a>
            </div>
            <div class="a-row a-size-small">
              <i class="a-icon a-icon-star-small"><span class="a-icon-alt">{rating} out of 5 stars</span></i>
              <a href="/dp/{asin}#customerReviews"><span class="a-size-base s-underline-text">{reviews:,}</span></a>
            </div>
            <div class="a-row a-size-base"><span class="a-size-base a-color-secondary">{bought_badge}</span></div>
            <div data-cy="price-recipe">
              <span class="a-price" data-a-size="xl"><span class="a-offscreen">${price_whole}.99</span></span>
            </div>
            <!-- Nested child with same data-asin to verify no double counting -->
            <button type="button" data-asin="{asin}" class="s-quick-look-btn">Quick look</button>
          </div>
        </div>
        """)

    # Organic listings for this page
    for offset in range(per_page_unique):
        idx = start_idx + offset
        asin = index_to_asin(idx)
        brand = BRANDS[idx % len(BRANDS)]
        ptype, _, _, _ = POD_CATALOG_TYPES[idx % len(POD_CATALOG_TYPES)]
        full_title = f"{keyword.title()} Retro Sunset POD {ptype} Edition {idx}"
        # Every 8th item renders generic `T-Shirt` in `<h2>` while full title lives in `img[alt]`
        h2_display_title = "T-Shirt" if idx % 8 == 0 else full_title
        price_whole = 15 + (idx % 14)
        rating = round(3.9 + (idx % 11) * 0.1, 1)

        if idx % 10 == 0:
            # Brand-new product with 0 reviews + spurious star element (tests Migration 061 phantom-rating guard)
            review_block_html = (
                '<div class="a-row a-size-small">'
                '<i class="a-icon a-icon-star-small"><span class="a-icon-alt">5.0 out of 5 stars</span></i>'
                '</div>'
            )
        else:
            reviews_str = f"{(idx * 15):,}" if idx % 5 != 0 else "1.4K"
            review_block_html = f"""
            <div class="a-row a-size-small">
              <i class="a-icon a-icon-star-small"><span class="a-icon-alt">{rating} out of 5 stars</span></i>
              <a href="/dp/{asin}#customerReviews"><span class="a-size-base s-underline-text">{reviews_str}</span></a>
            </div>
            """

        bought_html = (
            f'<div class="a-row a-size-base"><span class="a-size-base a-color-secondary">'
            f'{"1K+" if idx % 7 == 0 else f"{50 * ((idx % 6) + 1)}+"} bought in past month</span></div>'
            if idx % 4 != 0
            else ""
        )
        brand_html = (
            f'<h5 class="s-line-clamp-1"><span>{html.escape(brand)}</span></h5>'
            if idx % 3 != 0
            else ""
        )

        link_prefix = detail_origins[idx % len(detail_origins)] if detail_origins else ""
        cards_html.append(f"""
        <div data-asin="{asin}" data-index="{sponsored_duplicates + offset + 1}" data-component-type="s-search-result" class="s-result-item sg-col-4-of-24">
          <div class="sg-col-inner">
            <div class="s-product-image-container">
              <img class="s-image" src="{base_url}/images/I/{asin}_thumb.jpg" alt="{html.escape(full_title)}">
            </div>
            <div data-cy="title-recipe">
              {brand_html}
              <h2>
                <a class="a-link-normal s-underline-text" href="{link_prefix}/dp/{asin}/ref=sr_1_{offset + 1}">
                  <span class="a-size-base-plus a-color-base a-text-normal">{html.escape(h2_display_title)}</span>
                </a>
              </h2>
            </div>
            {review_block_html}
            {bought_html}
            <div data-cy="price-recipe">
              <span class="a-price" data-a-strike="true"><span class="a-offscreen">${price_whole + 5}.99</span></span>
              <span class="a-price" data-a-size="xl"><span class="a-offscreen">${price_whole}.99</span></span>
            </div>
          </div>
        </div>
        """)

    # Invalid card #2 (malformed ASIN)
    cards_html.append(
        '<div data-asin="INVALID_123" data-component-type="s-search-result" class="s-result-item">'
        '<h2><a href="/dp/INVALID_123"><span>Broken Card</span></a></h2></div>'
    )

    if page < max_pages:
        q_kw = keyword.replace(" ", "+")
        sort_qs = f"&amp;s={html.escape(sort)}" if sort else ""
        next_btn = (
            f'<a href="{serp_path}?k={q_kw}{sort_qs}&amp;page={page + 1}" '
            f'class="s-pagination-item s-pagination-next s-pagination-button">Next</a>'
        )
    else:
        next_btn = (
            '<span class="s-pagination-item s-pagination-next s-pagination-disabled" '
            'aria-disabled="true">Next</span>'
        )

    return f"""<!DOCTYPE html>
<html lang="en-US">
<head>
  <meta charset="UTF-8">
  <title>Amazon.com : {html.escape(keyword)}</title>
</head>
<body>
  <header>
    <div id="glow-ingress-block">
      <span id="glow-ingress-line1">Deliver to</span>
      <span id="glow-ingress-line2">{html.escape(zipcode_label)}</span>
    </div>
    <select id="searchDropdownBox">
      <option value="aps">All Departments</option>
      <option value="fashion-novelty" selected="selected">{html.escape(category)}</option>
    </select>
    <input id="twotabsearchtextbox" type="text" value="{html.escape(keyword)}">
  </header>
  <main id="search">
    <div class="s-main-slot s-result-list">
      {"".join(cards_html)}
    </div>
    <div class="s-pagination-strip">
      <span class="s-pagination-item s-pagination-selected" aria-label="Current page, page {page}">{page}</span>
      {next_btn}
    </div>
  </main>
</body>
</html>"""


def build_bestsellers_category_html(
    *,
    base_url: str,
    category_name: str = "Men's Novelty T-Shirts",
    page: int = 1,
    max_pages: int = 2,
    per_page: int = 12,
    zipcode_label: str = "Coalinga 93210",
) -> str:
    """Generates an Amazon Best Sellers / Category Grid page (`#zg` / `#gridItemRoot`)."""
    start_idx = (page - 1) * per_page + 1
    items: list[str] = []
    for i in range(per_page):
        idx = start_idx + i
        asin = index_to_asin(idx)
        title = f"Best Seller POD Graphic Tee Design #{idx}"
        items.append(f"""
        <div id="gridItemRoot" class="a-column a-span12 a-text-center">
          <div class="zg-grid-general-faceout" data-asin="{asin}">
            <span class="zg-bdg-text">#{idx}</span>
            <a class="a-link-normal" href="/dp/{asin}/ref=zg_bs_g_{idx}">
              <img src="{base_url}/images/I/{asin}_zg.jpg" alt="{html.escape(title)}">
              <div class="_cDEzb_p13n-sc-css-line-clamp-3_g3dy1">{html.escape(title)}</div>
            </a>
            <div class="a-icon-row">
              <a title="4.7 out of 5 stars" href="/product-reviews/{asin}">
                <i class="a-icon a-icon-star-small"><span class="a-icon-alt">4.7 out of 5 stars</span></i>
                <span class="a-size-small">{250 + idx * 8}</span>
              </a>
            </div>
            <span class="_cDEzb_p13n-sc-price_3mJ9Z">$19.99</span>
          </div>
        </div>
        """)

    next_li = (
        f'<li class="a-last"><a href="/gp/bestsellers/fashion/9056921011?pg={page + 1}">Next page</a></li>'
        if page < max_pages
        else '<li class="a-disabled a-last">Next page</li>'
    )

    return f"""<!DOCTYPE html>
<html lang="en-US">
<head><meta charset="UTF-8"><title>Amazon Best Sellers: Best {html.escape(category_name)}</title></head>
<body>
  <header>
    <div id="glow-ingress-block"><span id="glow-ingress-line2">{html.escape(zipcode_label)}</span></div>
  </header>
  <div id="zg">
    <h1 class="zg_banner_text">Best Sellers in {html.escape(category_name)}</h1>
    <div id="zg-right-col">{"".join(items)}</div>
    <ul class="a-pagination">
      <li class="a-selected"><a href="#">{page}</a></li>
      {next_li}
    </ul>
  </div>
</body>
</html>"""


def build_product_detail_html(
    *,
    asin: str,
    base_url: str,
    target_payload_kb: int = 180,
) -> str:
    """
    Generates realistic multi-layout Amazon US POD Product Detail HTML (~180 KB default)
    covering 5 distinct real-world Amazon DOM templates and V1 `artwork_url` vs `image_url` cases:
      - Layout A (idx % 4 in (0, 1)): Merch on Demand Apparel with `_CLa|2140,2000|81Art{asin}.png|`
        shirt composite URL -> `artwork_url = https://m.media-amazon.com/images/I/81Art{asin}.png`
      - Layout B (idx % 4 == 2): Home/Mug POD with `.jpg`-only product photo -> `artwork_url = null`
      - Layout C (idx % 4 == 3): PopSocket / Accessory with direct `.png` image -> `artwork_url = .../61Grip{asin}.png`
      - Variant D (idx % 10 == 0): Brand-new POD product WITHOUT BSR (`NOT_PRESENT`) and 0 reviews + spurious 5.0 stars
      - Layout E (idx % 17 == 0): `#SalesRank` layout + dynamic-image max-area `.png`
    """
    idx = asin_to_index(asin)
    ptype_label, ptd_code, crumbs, sub_cat = POD_CATALOG_TYPES[idx % len(POD_CATALOG_TYPES)]
    brand = BRANDS[idx % len(BRANDS)]
    parent_asin = f"B0PAR{(idx % 500):05d}" if (idx % 10 != 0 and idx % 17 != 0) else ""
    day = (idx % 28) + 1
    month_names = ["January", "March", "May", "July", "September", "October", "November"]
    date_raw = f"{month_names[idx % len(month_names)]} {day}, 2025"

    crumb_items = '\n<li class="a-breadcrumb-divider">›</li>\n'.join(
        f'<li><span class="a-list-item"><a class="a-link-normal a-color-tertiary" href="#">{html.escape(c)}</a></span></li>'
        for c in crumbs
    )

    # `<img src>` stays on `{base_url}` so Background Tab subresource tracking stays 100% local & offline-safe!
    main_img = f"{base_url}/images/I/{asin}_AC_SX679_.jpg"
    merch_composite_png = (
        f"https://m.media-amazon.com/images/I/B1shirt{idx:04d}."
        f"_CLa%7C2140%2C2000%7C81Art{asin}.png%7C0%2C0%2C2140%2C2000"
        f"%2B0.0%2C0.0%2C2140.0%2C2000.0_AC_SL1500_.png"
    )
    mug_hires_jpg = f"https://m.media-amazon.com/images/I/71Mug{asin}._AC_SL1500_.jpg"
    grip_hires_png = f"https://m.media-amazon.com/images/I/61Grip{asin}.png"
    kdp_dynamic_png = f"https://m.media-amazon.com/images/I/71Kdp{asin}.png"

    primary_rank = 8500 + (idx * 313) % 240000
    sub_rank_1 = 25 + (idx * 17) % 1500
    sub_rank_2 = 60 + (idx * 29) % 3200
    top_cat = crumbs[0]

    has_bsr = (idx % 10) != 0  # 90% of catalog has BSR, 10% are fresh POD uploads without BSR

    if idx % 17 == 0:
        # Layout E: Legacy `#SalesRank` + max-area dynamic PNG
        bsr_block = (
            f'<div id="SalesRank">Amazon Best Sellers Rank: #{primary_rank:,} in {html.escape(top_cat)} '
            f'(See Top 100 in {html.escape(top_cat)}) '
            f'<ul class="zg_hrsr"><li><span class="zg_hrsr_rank">#{sub_rank_1:,}</span> '
            f'<span class="zg_hrsr_ladder">in <a href="#">{html.escape(sub_cat)}</a></span></li></ul></div>'
            if has_bsr
            else ""
        )
        details_section = f"""
        <div id="detailBullets_feature_div">
          <ul class="a-unordered-list a-nostyle a-vertical">
            <li><span class="a-list-item"><span class="a-text-bold">ASIN &#8206;:&#8207;</span> <span>{asin}</span></span></li>
            <li><span class="a-list-item"><span class="a-text-bold">Date First Available &#8206;:&#8207;</span> <span>{date_raw}</span></span></li>
            <li><span class="a-list-item"><span class="a-text-bold">Product Type &#8206;:&#8207;</span> <span>{html.escape(ptype_label)}</span></span></li>
          </ul>
          {bsr_block}
        </div>
        """
        old_hires_attr = ""
        dynamic_map = {
            f"{base_url}/images/I/{asin}_AC_SX466_.jpg": [466, 560],
            kdp_dynamic_png: [1500, 1800],
        }
    elif idx % 4 == 2:
        # Layout B: Product Details Table + `.jpg`-only mockup (artwork_url MUST be null!)
        bsr_row = (
            f"""<tr>
              <th class="a-color-secondary a-size-base prodDetSectionEntry">Best Sellers Rank</th>
              <td><span>
                <span>#{primary_rank:,} in {html.escape(top_cat)} (<a href="#">See Top 100 in {html.escape(top_cat)}</a>)</span>
                <br><span>#{sub_rank_1:,} in <a href="#">{html.escape(sub_cat)}</a></span>
              </span></td>
            </tr>"""
            if has_bsr
            else ""
        )
        details_section = f"""
        <div id="prodDetails">
          <table id="productDetails_detailBullets_sections1" class="a-keyvalue prodDetTable">
            <tr><th class="prodDetSectionEntry">ASIN</th><td class="prodDetAttrValue">{asin}</td></tr>
            <tr><th class="prodDetSectionEntry">Brand</th><td class="prodDetAttrValue">{html.escape(brand)}</td></tr>
            <tr><th class="prodDetSectionEntry">Item Type Name</th><td class="prodDetAttrValue">{html.escape(ptype_label)}</td></tr>
            <tr><th class="prodDetSectionEntry">Date First Available</th><td class="prodDetAttrValue">{date_raw}</td></tr>
            {bsr_row}
          </table>
        </div>
        """
        old_hires_attr = f'data-old-hires="{mug_hires_jpg}"'
        dynamic_map = {
            main_img: [679, 815],
            mug_hires_jpg: [1500, 1500],
        }
    elif idx % 4 == 3:
        # Layout C: `#poExpander` + `#prodDetails` + direct `.png` image
        bsr_row = (
            f"""<tr>
              <th>Best Sellers Rank</th>
              <td>#{primary_rank:,} in {html.escape(top_cat)} (See Top 100 in {html.escape(top_cat)})
              #{sub_rank_1:,} in {html.escape(sub_cat)}
              #{sub_rank_2:,} in Novelty POD Gifts</td>
            </tr>"""
            if has_bsr
            else ""
        )
        details_section = f"""
        <div id="poExpander">
          <table>
            <tr class="po-brand"><td>Brand</td><td class="a-span9"><span class="po-break-word">{html.escape(brand)}</span></td></tr>
            <tr class="po-item_type_name"><td>Item Type Name</td><td class="a-span9"><span class="po-break-word">{html.escape(ptype_label)}</span></td></tr>
          </table>
        </div>
        <div id="prodDetails">
          <table id="productDetails_db_sections">
            <tr><th>ASIN</th><td>{asin}</td></tr>
            <tr><th>Date First Available</th><td>{date_raw}</td></tr>
            {bsr_row}
          </table>
        </div>
        """
        old_hires_attr = f'data-old-hires="{grip_hires_png}"'
        dynamic_map = {
            main_img: [679, 815],
            grip_hires_png: [1500, 1500],
        }
    else:
        # Layout A (Primary Merch on Demand Apparel): `#detailBulletsWrapper_feature_div` + `_CLa|...|81Art.png|`
        bsr_li = (
            f"""<li><span class="a-list-item">
              <span class="a-text-bold">Best Sellers Rank:</span>
              #{primary_rank:,} in {html.escape(top_cat)} (<a href="#">See Top 100 in {html.escape(top_cat)}</a>)
              <ul class="a-unordered-list a-nostyle a-vertical zg_hrsr">
                <li><span class="a-list-item">#{sub_rank_1:,} in <a href="#">{html.escape(sub_cat)}</a></span></li>
                <li><span class="a-list-item">#{sub_rank_2:,} in <a href="#">Novelty Graphic Apparel</a></span></li>
              </ul>
            </span></li>"""
            if has_bsr
            else ""
        )
        details_section = f"""
        <div id="merch-by-amazon-feature-div" data-feature-name="merchByAmazon"></div>
        <div id="detailBulletsWrapper_feature_div">
          <div id="detailBullets_feature_div">
            <ul class="a-unordered-list a-nostyle a-vertical">
              <li><span class="a-list-item"><span class="a-text-bold">Package Dimensions :</span> <span>10 x 8 x 1 inches; 4.8 Ounces</span></span></li>
              <li><span class="a-list-item"><span class="a-text-bold">Date First Available :</span> <span>{date_raw}</span></span></li>
              <li><span class="a-list-item"><span class="a-text-bold">Manufacturer :</span> <span>Amazon Merch on Demand</span></span></li>
              <li><span class="a-list-item"><span class="a-text-bold">ASIN :</span> <span>{asin}</span></span></li>
              {bsr_li}
            </ul>
          </div>
        </div>
        """
        old_hires_attr = f'data-old-hires="{merch_composite_png}"'
        dynamic_map = {
            f"{base_url}/images/I/{asin}_AC_SX466_.jpg": [466, 560],
            main_img: [679, 815],
            merch_composite_png: [1500, 1800],
        }

    dynamic_img_json = html.escape(json.dumps(dynamic_map), quote=True)

    twister_script = f"""
    <script type="a-state" data-a-state='{{"key":"twister-js-init-dpx-data"}}'>
      {{"parentAsin":"{parent_asin}","currentAsin":"{asin}","productTypeName":"{ptd_code}"}}
    </script>
    """

    byline_text = (
        f"Brand: {html.escape(brand)}"
        if idx % 2 == 0
        else f"Visit the {html.escape(brand)} Store"
    )

    if idx % 10 == 0:
        # Fresh upload with 0 reviews + spurious star text (verifies Migration 061 phantom-rating cleanup)
        reviews_div_html = f"""
        <div id="averageCustomerReviews" data-asin="{asin}">
          <span class="a-icon-alt">5.0 out of 5 stars</span>
        </div>
        """
    else:
        reviews_div_html = f"""
        <div id="averageCustomerReviews" data-asin="{asin}">
          <span id="acrPopover" title="4.6 out of 5 stars"><span class="a-icon-alt">4.6 out of 5 stars</span></span>
          <a id="acrCustomerReviewLink" href="#customerReviews"><span id="acrCustomerReviewText">{15 * idx:,} ratings</span></a>
        </div>
        """

    core_html = f"""<!DOCTYPE html>
<html lang="en-US">
<head>
  <meta charset="UTF-8">
  <title>Amazon.com: Retro POD {html.escape(ptype_label)} {asin}</title>
  <link rel="canonical" href="{base_url}/dp/{asin}">
  <link rel="stylesheet" href="{base_url}/assets/amz-mock.css">
</head>
<body>
  <div id="dp" class="clothing">
    <div id="wayfinding-breadcrumbs_feature_div">
      <ul class="a-unordered-list a-horizontal a-size-small">
        {crumb_items}
      </ul>
    </div>

    <div id="ppd">
      <form id="addToCart">
        <input type="hidden" id="ASIN" name="ASIN" value="{asin}">
      </form>
      <div id="centerCol">
        <a id="bylineInfo" class="a-link-normal" href="#">{byline_text}</a>
        <h1 id="title"><span id="productTitle">Retro Cat Sunset POD {html.escape(ptype_label)} ({asin})</span></h1>
        {reviews_div_html}
        <div id="feature-bullets">
          <ul>
            <li>Lightweight, classic fit, double-needle sleeve and bottom hem.</li>
            <li>Official print-on-demand graphic design for everyday wear and gifting.</li>
          </ul>
        </div>
      </div>

      <div id="leftCol">
        <div id="imageBlock">
          <div id="imgTagWrapperId">
            <img id="landingImage"
                 src="{main_img}"
                 {old_hires_attr}
                 data-a-dynamic-image="{dynamic_img_json}"
                 alt="Product image {asin}">
          </div>
        </div>
      </div>
    </div>

    {details_section}
    {twister_script}
    <script src="{base_url}/assets/amz-bundle.js" defer></script>
  </div>
"""

    target_bytes = max(4096, target_payload_kb * 1024)
    current_bytes = len(core_html.encode("utf-8")) + 20
    if current_bytes < target_bytes:
        remaining = target_bytes - current_bytes
        chunk = (
            '<div class="amz-hydration-meta" hidden data-feature="merch-recommendations">'
            '<span>Frequently bought together print-on-demand catalog metadata block 0123456789abcdef</span>'
            '</div>\n'
        )
        repeats = max(1, remaining // len(chunk))
        padding = chunk * repeats
    else:
        padding = ""

    return core_html + padding + "</body></html>"


def build_captcha_html() -> str:
    return """<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Robot Check</title></head>
<body>
  <div class="a-container">
    <h4>Enter the characters you see below</h4>
    <p>Sorry, we just need to make sure you're not a robot.</p>
    <form action="/errors/validateCaptcha" method="get">
      <input type="hidden" name="amzn" value="mocktoken">
      <input type="text" id="captchacharacters" name="field-keywords">
      <button type="submit">Continue shopping</button>
    </form>
  </div>
</body>
</html>"""


def build_not_found_html() -> str:
    """The page of a deleted product as amazon.com sent it on 2026-12-29 (HTTP 404): no CAPTCHA, but the notice to robots."""
    return """<!DOCTYPE html>
<!--
        To discuss automated access to Amazon data please contact api-services-support@amazon.com.
-->
<html lang="en">
<head><meta charset="utf-8"><title>
      Page Not Found
    </title></head>
<body>
  <a href="/ref=cs_404_logo"><img src="/images/G/01/error/logo.png" alt="Amazon"></a>
  <form action="/s" accept-charset="utf-8"><input name="k" placeholder="Search"><input type="submit" value="Go"></form>
  <div><img src="/images/G/01/error/title.png" alt="Sorry! We couldn't find that page. Try searching or go to Amazon's home page."></div>
  <a href="/dogsofamazon"><img alt="Dogs of Amazon" src="/images/G/01/error/dog.jpg"></a>
</body>
</html>"""


def build_dog_503_html() -> str:
    return """<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Sorry! Something went wrong!</title></head>
<body>
  <div>
    <img alt="Dogs of Amazon" src="/images/G/01/error/dog.jpg">
    <p>Sorry! Something went wrong on our end. Please go back and try again.</p>
  </div>
</body>
</html>"""
