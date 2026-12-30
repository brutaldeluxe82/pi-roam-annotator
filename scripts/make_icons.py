#!/usr/bin/env python3
"""Renders the extension icons (16, 32, 48, 128 PNG) from the Pi Roam pixel logo with Chromium headless."""
import os
import subprocess
import sys

CHROME = os.path.expanduser("~/.cache/ms-playwright/chromium-1254/chrome-linux64/chrome")

# Pi Roam's favicon.svg pixel map (4x4 cells): (x, y, w, h, colour)
PIXELS = [
    (0, 0, 3, 1, "#e48a7a"),
    (2, 1, 1, 1, "#e48a7a"),
    (0, 1, 1, 3, "#4f8eb3"),
    (1, 2, 1, 1, "#4f8eb3"),
    (3, 2, 1, 2, "#eab65d"),
]


def html(size: int, badge: bool) -> str:
    margin = round(size * 0.14)
    cell = max(1, (size - 2 * margin) // 4)
    offset = (size - cell * 4) / 2
    radius = round(size * 0.22)
    cells = "".join(
        f'<rect x="{offset + x * cell}" y="{offset + y * cell}" width="{w * cell}" height="{h * cell}" fill="{c}"/>'
        for x, y, w, h, c in PIXELS
    )
    pin = ""
    if badge:
        r = max(1.2, size * 0.15)
        cx = size * 0.79
        cy = size * 0.79
        stroke = max(1.2, size * 0.06)
        pin = (
            f'<circle cx="{cx}" cy="{cy}" r="{r + stroke}" fill="#141a26"/>'
            f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="#f59e0b"/>'
        )
    return f"""<!doctype html><html><head><style>
html,body{{margin:0;padding:0;background:transparent;overflow:hidden;width:{size}px;height:{size}px}}
svg{{display:block}}
</style></head><body>
<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" viewBox="0 0 {size} {size}" shape-rendering="crispEdges">
<defs>
<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
<stop offset="0" stop-color="#262626"/><stop offset="1" stop-color="#141414"/>
</linearGradient>
</defs>
<rect x="0.5" y="0.5" width="{size - 1}" height="{size - 1}" rx="{radius}" fill="url(#bg)" stroke="#3a3a3a" stroke-width="1"/>
{cells}
{pin}
</svg>
</body></html>"""


def render(size: int, out: str, badge: bool) -> None:
    page = f"/tmp/icon-{size}-{'b' if badge else 'p'}.html"
    open(page, "w").write(html(size, badge))
    subprocess.run(
        [
            CHROME,
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            "--hide-scrollbars",
            "--force-device-scale-factor=1",
            "--default-background-color=00000000",
            f"--window-size={size},{size}",
            f"--screenshot={out}",
            f"file://{page}",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "preview"
    if mode == "preview":
        for size in (16, 32, 128):
            render(size, f"/tmp/preview-plain-{size}.png", False)
            render(size, f"/tmp/preview-badge-{size}.png", True)
        print("previews in /tmp/preview-*.png")
    else:
        out_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "extension", "icons")
        os.makedirs(out_dir, exist_ok=True)
        for size in (16, 32, 48, 128):
            path = os.path.join(out_dir, f"icon{size}.png")
            render(size, path, badge=(mode == "badge"))
            print(path)
