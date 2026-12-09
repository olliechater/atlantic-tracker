#!/usr/bin/env python3
"""Shrink the stored satellite JPEGs so the published site stays under GitHub Pages' 1 GB limit.

    python3 tools/compress_sat.py <data/sat dir>

Every JPEG larger than its layer's size cap is re-saved at a lower quality (then a smaller size) until it fits.
Pictures that are already under the cap are never touched, so running this on every build causes no repeated quality loss.
"""
import os, sys
from multiprocessing import Pool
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
        for q in (62, 50, 40):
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

def job(args):
    layer, path, cap = args
    try:
        return (layer, *shrink(path, cap), None)
    except Exception as e:  # a damaged picture is left as it is
        return (layer, 0, 0, f'{os.path.basename(path)}: {e}')

def main(root: str) -> None:
    jobs = []
    for layer, cap in CAPS.items():
        d = os.path.join(root, layer)
        if os.path.isdir(d):
            jobs += [(layer, os.path.join(d, n), cap) for n in sorted(os.listdir(d)) if n.endswith('.jpg')]
    stats = {l: [0, 0, 0] for l in CAPS}  # before, after, recompressed
    with Pool(max(2, os.cpu_count() or 2)) as pool:  # one picture per core: the first run has ~1,200 to shrink
        for layer, b, a, err in pool.imap_unordered(job, jobs, chunksize=8):
            if err:
                print('  skipped', layer, err); continue
            st = stats[layer]; st[0] += b; st[1] += a; st[2] += (a < b)
    tb = ta = n = 0
    for layer, (b, a, k) in stats.items():
        if b:
            print(f'compress {layer}: {k} pictures recompressed, {b / 1e6:.0f} MB -> {a / 1e6:.0f} MB')
        tb += b; ta += a; n += k
    print(f'compress total: {n} pictures, {tb / 1e6:.0f} MB -> {ta / 1e6:.0f} MB')

if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'site/data/sat')
