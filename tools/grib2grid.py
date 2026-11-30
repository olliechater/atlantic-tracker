#!/usr/bin/env python3
"""Read NOAA GFS / GFS-Wave GRIB2 subsets and resample them onto the app's 2-degree grid.

usage: grib2grid.py OUT.json LATMIN LATMAX LONMIN LONMAX STEP kind:path:fh [kind:path:fh ...]
kind is 'atm' (GFS) or 'wave' (GFS-Wave). OUT.json = {"<fh>": {"<field>": [values row-major lat then lon, null = missing]}}.
Needs the `eccodes` and `numpy` Python packages.
"""
import json
import sys

import numpy as np

FINE_STEP = 0.5      # degrees: finer lattice for rain only (block average of the model's 0.25-degree points)
FINE_UNIT = 0.05     # mm/h per integer step of the stored 'prate_fine' values
from eccodes import codes_get, codes_get_array, codes_get_values, codes_grib_new_from_file, codes_is_defined, codes_release

# (shortName, typeOfLevel, level or None, stepType or None) -> field
ATM = {
    ('10u', 'heightAboveGround', 10, None): 'u10', ('10v', 'heightAboveGround', 10, None): 'v10',
    ('gust', 'surface', None, None): 'gust', ('prmsl', 'meanSea', None, None): 'prmsl',
    ('2t', 'heightAboveGround', 2, None): 't2', ('t', 'surface', None, None): 'tsfc',
    ('prate', 'surface', None, 'instant'): 'prate', ('cape', 'surface', None, None): 'cape',
    ('tcc', 'atmosphere', None, 'instant'): 'tcc',
}
WAVE = {
    ('swh', 'surface', None, None): 'hs', ('perpw', 'surface', None, None): 'tp', ('dirpw', 'surface', None, None): 'dp',
    ('shts', 'orderedSequenceData', 1, None): 'sh', ('mpts', 'orderedSequenceData', 1, None): 'sp',
    ('swdir', 'orderedSequenceData', 1, None): 'sd',
}


def lookup(table, short, tol, level, step_type):
    for (s, t, lv, st), name in table.items():
        if s == short and t == tol and (lv is None or lv == level) and (st is None or st == step_type):
            return name
    return None


def main():
    out, lat_min, lat_max, lon_min, lon_max, step = sys.argv[1:7]
    lat_min, lat_max, lon_min, lon_max, step = float(lat_min), float(lat_max), float(lon_min), float(lon_max), float(step)
    nlat = int(round((lat_max - lat_min) / step)) + 1
    nlon = int(round((lon_max - lon_min) / step)) + 1
    result = {}
    for job in sys.argv[7:]:
        kind, path, fh = job.split(':', 2)
        table = ATM if kind == 'atm' else WAVE
        slot = result.setdefault(fh, {})
        with open(path, 'rb') as f:
            while True:
                h = codes_grib_new_from_file(f)
                if h is None:
                    break
                try:
                    short = codes_get(h, 'shortName')
                    tol = codes_get(h, 'typeOfLevel')
                    level = codes_get(h, 'level')
                    step_type = codes_get(h, 'stepType') if codes_is_defined(h, 'stepType') else None
                    name = lookup(table, short, tol, level, step_type)
                    if name is None or name in slot:
                        continue
                    lats = codes_get_array(h, 'latitudes')
                    lons = codes_get_array(h, 'longitudes')
                    vals = codes_get_values(h).astype(float)
                finally:
                    codes_release(h)
                lons = np.where(lons > 180, lons - 360, lons)
                fi = (lats - lat_min) / step
                fj = (lons - lon_min) / step
                i, j = np.rint(fi).astype(int), np.rint(fj).astype(int)
                keep = (np.abs(fi - i) < 0.01) & (np.abs(fj - j) < 0.02) & (i >= 0) & (i < nlat) & (j >= 0) & (j < nlon)
                if name == 'prate':  # finer rain lattice: average the 0.25-degree points that fall in each 0.5-degree cell
                    fnl, fnn = int(round((lat_max - lat_min) / FINE_STEP)) + 1, int(round((lon_max - lon_min) / FINE_STEP)) + 1
                    fi2, fj2 = np.rint((lats - lat_min) / FINE_STEP).astype(int), np.rint((lons - lon_min) / FINE_STEP).astype(int)
                    ok = (fi2 >= 0) & (fi2 < fnl) & (fj2 >= 0) & (fj2 < fnn) & (np.abs(vals) < 1e19)
                    idx = fi2[ok] * fnn + fj2[ok]
                    tot, cnt = np.zeros(fnl * fnn), np.zeros(fnl * fnn)
                    np.add.at(tot, idx, np.maximum(vals[ok], 0)); np.add.at(cnt, idx, 1)
                    mean = np.where(cnt > 0, tot / np.maximum(cnt, 1), np.nan)
                    slot['prate_fine'] = [None if np.isnan(x) else int(round(float(x) * 3600 / FINE_UNIT)) for x in mean]
                grid = np.full(nlat * nlon, np.nan)
                v = vals[keep]
                v[(np.abs(v) > 1e19) | ((v >= 9998) & (kind == 'wave'))] = np.nan  # GFS-Wave marks land/ice as 9999 (pressure in Pa is legitimately >9998)
                grid[i[keep] * nlon + j[keep]] = v
                slot[name] = [None if np.isnan(x) else round(float(x), 4) for x in grid]
    with open(out, 'w') as f:
        json.dump(result, f)


if __name__ == '__main__':
    main()
