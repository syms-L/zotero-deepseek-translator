"""Build the application and item-pane icons from the supplied artwork.

This is a manual asset step, not part of ``npm run build``. It requires Pillow,
NumPy and OpenCV.
"""

from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np
from PIL import Image


ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "assets" / "deepseek-translator-icon-source.png"
OUT = ROOT / "addon" / "content" / "icons"


def transparent_master() -> Image.Image:
    image = Image.open(SOURCE).convert("RGB")
    rgb = np.asarray(image)
    whiteness = 255 - rgb.min(axis=2)
    candidates = (whiteness <= 110).astype(np.uint8)
    _, labels = cv2.connectedComponents(candidates, connectivity=8)

    border = np.concatenate(
        [labels[0, :], labels[-1, :], labels[:, 0], labels[:, -1]]
    )
    exterior_labels = set(int(value) for value in np.unique(border) if value)
    exterior = np.isin(labels, list(exterior_labels))

    solid = (whiteness >= 150) & (rgb.max(axis=2) - rgb.min(axis=2) >= 80)
    brand = tuple(int(value) for value in np.median(rgb[solid], axis=0))

    alpha = np.where(
        exterior,
        np.clip((whiteness.astype(np.float32) - 6) / 104, 0, 1),
        1,
    )
    rgba = np.dstack([rgb, np.round(alpha * 255).astype(np.uint8)])
    rgba[exterior, :3] = brand

    result = Image.fromarray(rgba, "RGBA")
    bounds = result.getchannel("A").point(lambda value: 255 if value > 8 else 0)
    result = result.crop(bounds.getbbox())

    side = max(result.size)
    margin = round(side * 0.04)
    square = Image.new("RGBA", (side + 2 * margin, side + 2 * margin))
    square.alpha_composite(
        result,
        ((square.width - result.width) // 2, (square.height - result.height) // 2),
    )
    return square


def write_png(master: Image.Image, size: int) -> None:
    path = OUT / f"deepseek-translator-{size}.png"
    master.resize((size, size), Image.Resampling.LANCZOS).save(path, optimize=True)
    print(f"wrote {path} ({size}x{size})")


def svg_contours(mask: np.ndarray, size: int, padding: float) -> list[np.ndarray]:
    points = cv2.findNonZero(mask.astype(np.uint8))
    x, y, width, height = cv2.boundingRect(points)
    scale = (size - 2 * padding) / max(width, height)
    offset_x = (size - width * scale) / 2
    offset_y = (size - height * scale) / 2
    contours, _ = cv2.findContours(mask, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)

    paths: list[np.ndarray] = []
    for contour in contours:
        if cv2.contourArea(contour) < 40:
            continue
        mapped = contour.reshape(-1, 2).astype(np.float32)
        mapped[:, 0] = (mapped[:, 0] - x) * scale + offset_x
        mapped[:, 1] = (mapped[:, 1] - y) * scale + offset_y
        mapped = cv2.approxPolyDP(mapped.reshape(-1, 1, 2), 0.14, True).reshape(
            -1, 2
        )
        if len(mapped) >= 3:
            paths.append(mapped)
    return paths


def write_svg(mask: np.ndarray, size: int) -> None:
    paths = svg_contours(mask, size, padding=0.8)
    commands: list[str] = []
    for contour in paths:
        points = " ".join(
            f"{point[0]:.2f},{point[1]:.2f}" for point in contour
        )
        commands.append(f"M {points} Z")
    svg = (
        f'<svg width="{size}" height="{size}" viewBox="0 0 {size} {size}" '
        'fill="none" xmlns="http://www.w3.org/2000/svg">\n'
        f'  <path d="{" ".join(commands)}" fill="context-fill" '
        'fill-rule="evenodd"/>\n'
        "</svg>\n"
    )
    path = OUT / f"section-{size}.svg"
    path.write_text(svg, encoding="utf-8", newline="\n")
    print(f"wrote {path} ({len(paths)} contour(s))")


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    master = transparent_master()
    for size in (48, 96):
        write_png(master, size)

    source = np.asarray(Image.open(SOURCE).convert("RGB"))
    mask = ((255 - source.min(axis=2)) >= 110).astype(np.uint8) * 255
    for size in (16, 20):
        write_svg(mask, size)


if __name__ == "__main__":
    main()
