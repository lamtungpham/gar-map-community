#!/usr/bin/env python3
"""Generate a compact AngelCode BMFont (.fnt + .png) subset for GarMap on Garmin fr255.

Source font: Be Vietnam Pro SemiBold (SIL Open Font License 1.1)
License file in repo: resources/fonts/BeVietnamPro-OFL.txt

Usage:
    python3 scripts/gen_vi_fonts.py <path-to-BeVietnamPro-SemiBold.ttf> [font_size]
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

VI_LOWER = "àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ"
VI_UPPER = VI_LOWER.upper()
EXTRA_PUNCT = "–…"

PREVIEW_STRINGS = [
    ("Phố Huế", (255, 255, 255)),
    ("Phố Hàng Bài", (255, 255, 255)),
    ("Ngã tư Hai Bà Trưng", (255, 255, 255)),
    ("Phố Lý Thường Kiệt", (255, 255, 255)),
    ("Phố Quang Trung", (255, 255, 255)),
    ("Hồ Thiền Quang", (255, 255, 255)),
    ("30 km/h  |  3 phút", (255, 255, 255)),
    ("Z:250m  CHẠY", (0, 255, 0)),
    ("Z:250m  TẠM DỪNG", (255, 255, 0)),
    ("Ấ Ắ Ế Ố Ớ Ứ Ặ Ệ Ộ Ợ Ự Ỵ Đ đ", (255, 255, 255)),
    ("ả ã ạ ằ ắ ẳ ẵ ặ ầ ấ ẩ ẫ ậ ẻ ẽ ẹ", (220, 220, 220)),
    ("ề ế ể ễ ệ ỉ ĩ ị ỏ õ ọ ồ ố ổ ỗ ộ", (220, 220, 220)),
    ("ờ ớ ở ỡ ợ ủ ũ ụ ừ ứ ử ữ ự ỳ ỷ ỹ ỵ", (220, 220, 220)),
]


def build_charset() -> list[str]:
    chars = [chr(cp) for cp in range(0x20, 0x7F)]
    for ch in VI_LOWER + VI_UPPER + EXTRA_PUNCT:
        if ch not in chars:
            chars.append(ch)
    chars.sort(key=ord)
    return chars


def next_pow2(n: int) -> int:
    p = 1
    while p < n:
        p *= 2
    return p


def render_glyph(
    font: ImageFont.FreeTypeFont,
    ch: str,
    mono_threshold: int = 0,
) -> tuple[Image.Image | None, int, int, int]:
    """Return (tight_grayscale_img, xoffset, top_rel_baseline, xadvance)."""
    xadvance = max(1, int(round(font.getlength(ch))))
    if ch == " ":
        return None, 0, 0, xadvance

    # Render onto a generous scratch canvas using baseline anchor ("ls")
    pad = 12
    w_est = max(24, xadvance + pad * 2 + 16)
    h_est = max(40, int(font.size * 3))
    ox = pad + 4
    oy = int(h_est * 0.68)

    img = Image.new("L", (w_est, h_est), 0)
    draw = ImageDraw.Draw(img)
    draw.text((ox, oy), ch, fill=255, font=font, anchor="ls")
    if mono_threshold > 0:
        img = img.point(lambda p: 255 if p >= mono_threshold else 0)

    bbox = img.getbbox()
    if bbox is None:
        return None, 0, 0, xadvance

    left, top, right, bottom = bbox
    crop = img.crop(bbox)
    xoffset = left - ox
    top_rel = top - oy
    return crop, xoffset, top_rel, xadvance


def pack_glyphs(
    glyphs: list[tuple[str, Image.Image | None, int, int, int]],
    padding: int = 1,
) -> tuple[int, int, dict[int, tuple[int, int, int, int]]]:
    """Simple shelf packing into compact width x height atlas (power-of-two height <= width)."""
    # Try candidate widths to find the smallest atlas area
    drawable = [(ord(ch), img) for ch, img, _, _, _ in glyphs if img is not None]
    # Sort tallest first for tighter packing
    drawable.sort(key=lambda item: (-item[1].height, -item[1].width))

    best = None
    for atlas_w in (128, 192, 256, 320, 384, 512):
        x = padding
        y = padding
        row_h = 0
        pos: dict[int, tuple[int, int, int, int]] = {}
        ok = True
        for cp, img in drawable:
            gw, gh = img.size
            if gw + padding * 2 > atlas_w:
                ok = False
                break
            if x + gw + padding > atlas_w:
                x = padding
                y += row_h + padding
                row_h = 0
            pos[cp] = (x, y, gw, gh)
            x += gw + padding
            if gh > row_h:
                row_h = gh
        if not ok:
            continue
        atlas_h = y + row_h + padding
        # Prefer smallest total pixel area, keeping width <= 256 when possible
        area = atlas_w * atlas_h
        if best is None or area < best[0]:
            best = (area, atlas_w, atlas_h, pos)

    assert best is not None, "Failed to pack glyph atlas"
    _, w, h, pos = best
    # Keep power-of-two width/height for cleanest GPU/resource compatibility?
    # Note: Garmin accepts arbitrary dimensions, but pow2-friendly <=256x256 is safest.
    return w, h, pos


def generate_bmfont(
    ttf_path: Path,
    out_dir: Path,
    base_name: str,
    font_size: int,
    mono_threshold: int = 0,
) -> tuple[Path, Path]:
    font = ImageFont.truetype(str(ttf_path), font_size)
    chars = build_charset()

    raw_glyphs: list[tuple[str, Image.Image | None, int, int, int]] = []
    min_top = 0
    max_bottom = 0
    for ch in chars:
        img, xoff, top_rel, xadv = render_glyph(font, ch, mono_threshold=mono_threshold)
        raw_glyphs.append((ch, img, xoff, top_rel, xadv))
        if img is not None:
            min_top = min(min_top, top_rel)
            max_bottom = max(max_bottom, top_rel + img.height)

    # Shift baseline so the highest Vietnamese stacked mark fits cleanly with yoffset >= 0
    base = -min_top
    line_height = max_bottom - min_top

    atlas_w, atlas_h, positions = pack_glyphs(raw_glyphs, padding=1)
    atlas = Image.new("L", (atlas_w, atlas_h), 0)

    png_name = f"{base_name}_0.png"
    fnt_path = out_dir / f"{base_name}.fnt"
    png_path = out_dir / png_name

    lines = [
        (
            f'info face="{ttf_path.stem}" size={font_size} bold=0 italic=0 '
            f'charset="" unicode=1 stretchH=100 smooth=1 aa=1 padding=0,0,0,0 spacing=1,1 outline=0'
        ),
        (
            f"common lineHeight={line_height} base={base} scaleW={atlas_w} scaleH={atlas_h} "
            f"pages=1 packed=0 alphaChnl=1 redChnl=0 greenChnl=0 blueChnl=0"
        ),
        f'page id=0 file="{png_name}"',
        f"chars count={len(raw_glyphs)}",
    ]

    for ch, img, xoff, top_rel, xadv in raw_glyphs:
        cp = ord(ch)
        if img is None:
            lines.append(
                f"char id={cp:<4} x=0     y=0     width=0     height=0     "
                f"xoffset=0     yoffset=0     xadvance={xadv:<4} page=0  chnl=15"
            )
            continue
        gx, gy, gw, gh = positions[cp]
        atlas.paste(img, (gx, gy))
        yoff = base + top_rel
        lines.append(
            f"char id={cp:<4} x={gx:<5} y={gy:<5} width={gw:<5} height={gh:<5} "
            f"xoffset={xoff:<5} yoffset={yoff:<5} xadvance={xadv:<4} page=0  chnl=15"
        )

    lines.append("kernings count=0")

    out_dir.mkdir(parents=True, exist_ok=True)
    atlas.save(png_path, format="PNG", optimize=True)
    fnt_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    print(
        f"Generated {base_name}: size={font_size}px lineHeight={line_height} base={base} "
        f"glyphs={len(raw_glyphs)} atlas={atlas_w}x{atlas_h}"
    )
    print(f"  {fnt_path}: {fnt_path.stat().st_size} bytes")
    print(f"  {png_path}: {png_path.stat().st_size} bytes")
    return fnt_path, png_path


def render_preview_from_bmfont(fnt_path: Path, png_path: Path, out_preview: Path) -> None:
    """Strictly parse the generated .fnt/.png and blit each test string (no FreeType)."""
    glyphs: dict[int, dict[str, int]] = {}
    line_height = 20
    for line in fnt_path.read_text(encoding="utf-8").splitlines():
        if line.startswith("common "):
            parts = dict(p.split("=") for p in line.split()[1:])
            line_height = int(parts["lineHeight"])
        elif line.startswith("char "):
            parts = dict(p.split("=") for p in line.split()[1:])
            glyphs[int(parts["id"])] = {k: int(v) for k, v in parts.items()}

    atlas = Image.open(png_path).convert("L")
    pad = 12
    w = 340
    h = pad * 2 + len(PREVIEW_STRINGS) * (line_height + 6)
    canvas = Image.new("RGB", (w, h), (0, 0, 0))

    y = pad
    missing: list[str] = []
    for text, color in PREVIEW_STRINGS:
        x = pad
        for ch in text:
            g = glyphs.get(ord(ch))
            if g is None:
                missing.append(ch)
                continue
            if g["width"] > 0 and g["height"] > 0:
                crop = atlas.crop((g["x"], g["y"], g["x"] + g["width"], g["y"] + g["height"]))
                tint = Image.new("RGB", crop.size, color)
                canvas.paste(tint, (x + g["xoffset"], y + g["yoffset"]), mask=crop)
            x += g["xadvance"]
        y += line_height + 6

    if missing:
        raise RuntimeError(f"Missing glyphs in BMFont preview: {sorted(set(missing))}")

    out_preview.parent.mkdir(parents=True, exist_ok=True)
    # Save 2x nearest-neighbor for easy visual inspection
    canvas_2x = canvas.resize((w * 2, h * 2), Image.Resampling.NEAREST)
    canvas_2x.save(out_preview)
    print(f"Preview saved (2x nearest): {out_preview}")


def main() -> None:
    mono_threshold = 0
    args = sys.argv[1:]
    pos_args: list[str] = []
    i = 0
    while i < len(args):
        if args[i] == "--mono-threshold" and i + 1 < len(args):
            mono_threshold = int(args[i + 1])
            i += 2
            continue
        pos_args.append(args[i])
        i += 1

    if len(pos_args) < 1:
        print("Usage: python3 scripts/gen_vi_fonts.py <BeVietnamPro-SemiBold.ttf> [font_size] [preview_png] [base_name] [--mono-threshold N]")
        sys.exit(1)

    ttf_path = Path(pos_args[0])
    font_size = int(pos_args[1]) if len(pos_args) >= 2 else 14
    arg3 = pos_args[2] if len(pos_args) >= 3 else None
    preview_path = Path(arg3) if (arg3 is not None and arg3.endswith(".png")) else None
    base_name = (
        pos_args[3]
        if len(pos_args) >= 4
        else (arg3 if (arg3 is not None and not arg3.endswith(".png")) else f"vi_ui_{font_size}")
    )
    out_dir = Path(__file__).resolve().parent.parent / "resources" / "fonts"

    fnt_path, png_path = generate_bmfont(ttf_path, out_dir, base_name, font_size, mono_threshold=mono_threshold)
    if preview_path is not None:
        render_preview_from_bmfont(fnt_path, png_path, preview_path)


if __name__ == "__main__":
    main()
