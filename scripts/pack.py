#!/usr/bin/env python3
"""Packs the browser extension into two release zips under dist/: Chrome (manifest.json) and Firefox (manifest.firefox.json)."""
import json
import os
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXT = os.path.join(ROOT, "extension")
DIST = os.path.join(ROOT, "dist")


def build(out: str, manifest: str) -> None:
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for name in sorted(os.listdir(EXT)):
            source = os.path.join(EXT, name)
            if not os.path.isfile(source):
                continue
            if name in ("manifest.json", "manifest.firefox.json"):
                if name != manifest:
                    continue
                archive.write(source, "manifest.json")
            else:
                archive.write(source, name)


def main() -> None:
    version = json.load(open(os.path.join(ROOT, "plugin.json")))["version"]
    os.makedirs(DIST, exist_ok=True)
    for target, manifest in (
        (f"pi-roam-annotator-chrome-{version}.zip", "manifest.json"),
        (f"pi-roam-annotator-firefox-{version}.zip", "manifest.firefox.json"),
    ):
        out = os.path.join(DIST, target)
        build(out, manifest)
        print(out)


if __name__ == "__main__":
    main()
