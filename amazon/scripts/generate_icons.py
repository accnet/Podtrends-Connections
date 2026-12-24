"""Generate crisp PNG icons (16, 32, 48, 128) for Amazon Collector Chrome Extension."""
from pathlib import Path
from PIL import Image, ImageDraw

ICON_DIR = Path(__file__).resolve().parent.parent / "extension" / "icons"
ICON_DIR.mkdir(parents=True, exist_ok=True)


def make_icon(size: int) -> Image.Image:
    scale = 4
    s = size * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Rounded dark-slate / indigo admin badge
    pad = int(s * 0.06)
    radius = int(s * 0.24)
    draw.rounded_rectangle(
        [pad, pad, s - pad, s - pad],
        radius=radius,
        fill=(15, 23, 42, 255),
        outline=(245, 158, 11, 255),
        width=max(2, int(s * 0.05)),
    )

    # Stylized data bars (amber / emerald / sky) symbolizing POD & BSR analytics
    bar_w = int(s * 0.14)
    gap = int(s * 0.07)
    total_w = 3 * bar_w + 2 * gap
    start_x = (s - total_w) // 2
    bottom_y = int(s * 0.76)

    heights = [0.28, 0.44, 0.56]
    colors = [
        (56, 189, 248, 255),   # sky-400
        (245, 158, 11, 255),   # amber-500
        (16, 185, 129, 255),   # emerald-500
    ]
    for idx, (h_ratio, color) in enumerate(zip(heights, colors)):
        x0 = start_x + idx * (bar_w + gap)
        y0 = bottom_y - int(s * h_ratio)
        draw.rounded_rectangle(
            [x0, y0, x0 + bar_w, bottom_y],
            radius=max(2, bar_w // 3),
            fill=color,
        )

    return img.resize((size, size), Image.Resampling.LANCZOS)


def main() -> None:
    for sz in (16, 32, 48, 128):
        out = ICON_DIR / f"icon-{sz}.png"
        make_icon(sz).save(out, format="PNG")
        print(f"Generated {out}")


if __name__ == "__main__":
    main()
