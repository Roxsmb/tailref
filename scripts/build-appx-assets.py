"""Generate the Microsoft Store (APPX/MSIX) image assets.

Source: build/icon.png (512x512 rounded paper card, produced by
scripts/build-brand-assets.py).  The card background is #FAFAF8, the same
value used as appx.backgroundColor, so the tiles blend into the Start menu
and the wide/splash canvases need no second visual language.

Run: python scripts/build-appx-assets.py
Output: build/appx/*.png
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "build" / "icon.png"
OUT = ROOT / "build" / "appx"

BG = (250, 250, 248, 255)  # #FAFAF8 - matches appx.backgroundColor
PAD = 0.10                 # safe margin for tile assets

# name -> (width, height)
SQUARE = {
    "StoreLogo.png": 50,
    "Square44x44Logo.png": 44,
    "SmallTile.png": 71,
    "Square150x150Logo.png": 150,
    "LargeTile.png": 310,
}
CANVAS = {
    "Wide310x150Logo.png": (310, 150),
    "SplashScreen.png": (620, 300),
}


def load_source() -> Image.Image:
    im = Image.open(SRC).convert("RGBA")
    im.load()
    return im


def resize(im: Image.Image, size: int) -> Image.Image:
    return im.resize((size, size), Image.LANCZOS)


def square_asset(mark: Image.Image, size: int) -> Image.Image:
    """Full-bleed card, identical to the Windows/desktop icon."""
    return resize(mark, size)


def canvas_asset(mark: Image.Image, size: tuple[int, int]) -> Image.Image:
    """Paper canvas with the card centred at the shorter edge minus padding."""
    width, height = size
    canvas = Image.new("RGBA", size, BG)
    inner = int(min(width, height) * (1 - PAD * 2))
    card = resize(mark, inner)
    canvas.paste(card, ((width - inner) // 2, (height - inner) // 2), card)
    return canvas


def main() -> int:
    if not SRC.is_file():
        raise SystemExit(f"missing source icon: {SRC}")
    mark = load_source()
    OUT.mkdir(parents=True, exist_ok=True)

    written = []
    for name, size in SQUARE.items():
        path = OUT / name
        square_asset(mark, size).save(path, optimize=True)
        written.append(path)
    for name, size in CANVAS.items():
        path = OUT / name
        canvas_asset(mark, size).save(path, optimize=True)
        written.append(path)

    for path in written:
        print(f"  {path.relative_to(ROOT)}  "
              f"({path.stat().st_size / 1024:.1f} KB, "
              f"{Image.open(path).width}x{Image.open(path).height})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
