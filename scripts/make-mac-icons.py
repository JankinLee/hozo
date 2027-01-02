"""Regenerate the macOS app icon and menu-bar template images.

Run from any directory with Pillow installed: python scripts/make-mac-icons.py
The binaries are committed; this script documents and reproduces them. The font is a
bold sans fallback chain because the Hozo icon uses a lowercase "h" glyph.
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"
FONT_CANDIDATES = [
    Path("C:/Windows/Fonts/segoeuib.ttf"),
    Path("C:/Windows/Fonts/arialbd.ttf"),
    Path("/System/Library/Fonts/Supplemental/Arial Bold.ttf"),
    Path("/Library/Fonts/Arial Bold.ttf"),
    Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
]


def find_font() -> Path:
    for candidate in FONT_CANDIDATES:
        if candidate.exists():
            return candidate
    raise SystemExit("no bold sans font found; add a candidate to FONT_CANDIDATES")


FONT = str(find_font())


def make_icon(size: int) -> Image.Image:
    s = size / 256.0
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle(
        [round(8 * s), round(8 * s), round((256 - 8) * s), round((256 - 8) * s)],
        radius=round(56 * s),
        fill=(18, 21, 28, 255),
        outline=(61, 220, 151, 255),
        width=max(1, round(8 * s)),
    )
    d.ellipse(
        [round(176 * s), round(48 * s), round(212 * s), round(84 * s)],
        fill=(61, 220, 151, 255),
    )
    font = ImageFont.truetype(FONT, round(150 * s))
    d.text((round(38 * s), round(74 * s)), "h", font=font, fill=(240, 244, 250, 255))
    return img


def glyph_mask(size: int) -> Image.Image:
    big = size * 4
    canvas = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(canvas)
    font = ImageFont.truetype(FONT, round(big * 0.86))
    bbox = d.textbbox((0, 0), "h", font=font)
    width = bbox[2] - bbox[0]
    height = bbox[3] - bbox[1]
    d.text(
        ((big - width) / 2 - bbox[0], (big - height) / 2 - bbox[1]),
        "h",
        font=font,
        fill=(0, 0, 0, 255),
    )
    return canvas.resize((size, size), Image.LANCZOS)


BUILD.mkdir(parents=True, exist_ok=True)
make_icon(1024).save(
    BUILD / "icon.icns",
    format="ICNS",
    sizes=[(16, 16), (32, 32), (64, 64), (128, 128), (256, 256), (512, 512), (1024, 1024)],
)
glyph_mask(16).save(BUILD / "trayTemplate.png")
glyph_mask(32).save(BUILD / "trayTemplate@2x.png")
print("mac icon assets written to", BUILD)
