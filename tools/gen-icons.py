#!/usr/bin/env python3
"""Генерация иконок-заглушек OMP для всех платформ.

Одноразовый инструмент: результат (PNG) коммитится в репозиторий.
Запуск: python tools/gen-icons.py  (требуется Pillow)
"""
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent

BRAND_TOP = (79, 140, 255)
BRAND_BOTTOM = (47, 111, 224)
WHITE = (244, 246, 251)


def rounded_gradient(size: int) -> Image.Image:
    image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    radius = int(size * 0.22)
    draw.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=BRAND_BOTTOM)

    for y in range(size):
        ratio = y / max(size - 1, 1)
        color = tuple(
            int(BRAND_TOP[i] + (BRAND_BOTTOM[i] - BRAND_TOP[i]) * ratio) for i in range(3)
        )
        draw.line((0, y, size, y), fill=color)

    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    image.putalpha(mask)
    return image


def play_mark(canvas: Image.Image) -> None:
    size = canvas.size[0]
    draw = ImageDraw.Draw(canvas)
    # Треугольник «play» по центру.
    left = size * 0.36
    top = size * 0.28
    height = size * 0.44
    draw.polygon(
        [(left, top), (left, top + height), (left + height * 0.95, top + height / 2)],
        fill=WHITE,
    )


def make_icon(size: int) -> Image.Image:
    canvas = rounded_gradient(size)
    play_mark(canvas)
    return canvas


def make_banner(width: int, height: int) -> Image.Image:
    square = rounded_gradient(height)
    canvas = square.resize((width, height))
    draw = ImageDraw.Draw(canvas)
    # Треугольник «play» по центру баннера.
    left = width * 0.42
    top = height * 0.26
    size = height * 0.48
    draw.polygon([(left, top), (left, top + size), (left + size, top + size / 2)], fill=WHITE)
    return canvas


def save(image: Image.Image, relative: str) -> None:
    target = ROOT / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    image.save(target)
    print("icon:", relative, image.size)


def main() -> None:
    # webOS
    save(make_icon(80), "apps/webos/icon.png")
    save(make_icon(130), "apps/webos/largeIcon.png")

    # Tizen
    save(make_icon(117), "apps/tizen/icon.png")

    # Android Phone
    for density, size in {
        "mdpi": 48,
        "hdpi": 72,
        "xhdpi": 96,
        "xxhdpi": 144,
        "xxxhdpi": 192,
    }.items():
        save(make_icon(size), f"apps/android-phone/app/src/main/res/mipmap-{density}/ic_launcher.png")

    # Android TV
    for density, size in {"xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}.items():
        save(make_icon(size), f"apps/android-tv/app/src/main/res/mipmap-{density}/ic_launcher.png")
    save(make_banner(320, 180), "apps/android-tv/app/src/main/res/drawable-xhdpi/tv_banner.png")


if __name__ == "__main__":
    main()
