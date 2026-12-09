#!/usr/bin/env python3
"""Shrink the stored satellite JPEGs so the published site stays under GitHub Pages' 1 GB limit.

    python3 tools/compress_sat.py <data/sat dir>

Every JPEG larger than its layer's size cap is re-saved at a lower quality (then a smaller size) until it fits.
Pictures that are already under the cap are never touched, so running this on every build causes no repeated quality loss.
"""
import os, sys
from PIL import Image

# layer id -> size cap in bytes (JPEG layers only; PNG rain / sea-temperature pictures are small already)
CAPS = {'gc2': 450_000, 'ir3': 300_000, 'ir4': 300_000}

def shrink(path: str, cap: int) -> tuple[int, int]:
    before = os.path.getsize(path)
    if before <= cap:
        return before, before
    im = Image.open(path); im.load()
    if im.mode != 'RGB' and im.mode != 'L':
        im = im.convert('RGB')
    scale = 1.0
    while True:
        for q in (72, 64, 56, 48, 40):
            tmp = path + '.tmp'
            (im if scale == 1.0 else im.resize((round(im.width * scale), round(im.height * scale)), Image.LANCZOS)).save(tmp, 'JPEG', quality=q, optimize=True, progressive=True)
            if os.path.getsize(tmp) <= cap:
                os.replace(tmp, path)
                return before, os.path.getsize(path)
            os.remove(tmp)
        scale *= 0.85
        if scale < 0.5:  # give up shrinking further: keep the q=40 full-size result
            tmp = path + '.tmp'; im.save(tmp, 'JPEG', quality=40, optimize=True, progressive=True); os.replace(tmp, path)
            return before, os.path.getsize(path)

def main(root: str) -> None:
    tot_b = tot_a = n = 0
    for layer, cap in CAPS.items():
        d = os.path.join(root, layer)
        if not os.path.isdir(d):
            continue
        lb = la = ln = 0
        for name in sorted(os.listdir(d)):
            if not name.endswith('.jpg'):
                continue
            try:
                b, a = shrink(os.path.join(d, name), cap)
            except Exception as e:  # a damaged picture is left as it is
                print(f'  skipped {layer}/{name}: {e}'); continue
            lb += b; la += a; ln += (a < b)
        print(f'compress {layer}: {ln} pictures recompressed, {lb / 1e6:.0f} MB -> {la / 1e6:.0f} MB')
        tot_b += lb; tot_a += la; n += ln
    print(f'compress total: {n} pictures, {tot_b / 1e6:.0f} MB -> {tot_a / 1e6:.0f} MB')

if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'site/data/sat')
