"""
Reservoir Water Spread Tracker - automatic data updater.

Runs on GitHub Actions every week (or on your own computer / Colab).
For every reservoir in reservoirs.json it:
  1. finds the reservoir outline from the JRC maximum water extent,
  2. measures water area on every new Sentinel-2 date,
  3. adds the new rows to docs/data/<slug>.csv,
  4. writes docs/data/index.json, which the web page reads.

It uses the same method as gee/reservoir-tracker-app.js.

Login:
  - On GitHub: set the repository secret EE SERVICE ACCOUNT KEY (named
    EE_SERVICE_ACCOUNT_KEY) to the full JSON key of a Google service account
    that is allowed to use Earth Engine.
  - On your own computer or Colab: just run it; it opens the normal
    Earth Engine sign-in. Set EE_PROJECT to your Cloud project id.
"""

import csv
import datetime as dt
import json
import os
import sys
from pathlib import Path

import ee

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "docs" / "data"
OUTLINES = DATA / "outlines"

FIRST_DATE = "2019-01-01"     # Sentinel-2 surface reflectance is complete over India from about here
CLOUD_SCORE_LIMIT = 0.60      # Cloud Score+ value, higher means clearer
WATER_THRESHOLD = 0.0         # MNDWI above this value counts as water
MIN_CLEAR_PERCENT = 80        # dates with less clear sky over the reservoir are skipped
ANALYSIS_SCALE = 20           # metres
DAM_SEARCH_METRES = 2000

HEADERS = ["Date", "Water area (sq km)", "Clear sky (%)"]


# ---------------------------------------------------------------- login
def login():
    key = os.environ.get("EE_SERVICE_ACCOUNT_KEY")
    project = os.environ.get("EE_PROJECT")
    if key:
        info = json.loads(key)
        creds = ee.ServiceAccountCredentials(info["client_email"], key_data=key)
        ee.Initialize(creds, project=project or info.get("project_id"))
    else:
        ee.Authenticate()
        ee.Initialize(project=project)


# ---------------------------------------------------------------- science
def reservoir_outline(res):
    dam = ee.Geometry.Point([res["lon"], res["lat"]])
    box = dam.buffer(res["radiusKm"] * 1000).bounds()
    ever_water = ee.Image("JRC/GSW1_4/GlobalSurfaceWater").select("max_extent").selfMask()
    polygons = ever_water.reduceToVectors(
        geometry=box, scale=30, geometryType="polygon",
        eightConnected=True, maxPixels=1e10, tileScale=4,
    )
    near_dam = (polygons.filterBounds(dam.buffer(DAM_SEARCH_METRES))
                .map(lambda f: f.set("area", f.geometry().area(100)))
                .sort("area", False))
    outline = ee.Feature(ee.Algorithms.If(
        near_dam.size().gt(0), near_dam.first(), ee.Feature(dam.buffer(3000))))
    return outline.geometry()


def daily_images(zone, start, end):
    s2 = (ee.ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
          .filterBounds(zone).filterDate(start, end)
          .linkCollection(ee.ImageCollection("GOOGLE/CLOUD_SCORE_PLUS/V1/S2_HARMONIZED"), ["cs_cdf"]))
    days = (s2.aggregate_array("system:time_start")
            .map(lambda t: ee.Date(t).format("YYYY-MM-dd"))
            .distinct().sort())

    def mosaic(d):
        day = ee.Date.parse("YYYY-MM-dd", d)
        return (s2.filterDate(day, day.advance(1, "day")).mosaic()
                .set("system:time_start", day.millis()).set("date", d))

    return ee.ImageCollection(days.map(mosaic))


def measure(zone, start, end):
    zone_area = zone.area(10).divide(1e6)
    pixel_area = ee.Image.pixelArea().divide(1e6)

    def one(img):
        clear = img.select("cs_cdf").gte(CLOUD_SCORE_LIMIT).unmask(0)
        water = img.normalizedDifference(["B3", "B11"]).gt(WATER_THRESHOLD).And(clear).unmask(0)
        sums = ee.Image.cat(
            water.multiply(pixel_area).rename("water"),
            clear.multiply(pixel_area).rename("clear"),
        ).reduceRegion(reducer=ee.Reducer.sum(), geometry=zone,
                       scale=ANALYSIS_SCALE, maxPixels=1e10, tileScale=4)
        return ee.Feature(None, {
            "date": img.get("date"),
            "water": sums.get("water"),
            "clear": ee.Number(sums.get("clear")).divide(zone_area).multiply(100),
        })

    fc = daily_images(zone, start, end).map(one)
    return fc.reduceColumns(ee.Reducer.toList(3), ["date", "water", "clear"]).get("list").getInfo()


# ---------------------------------------------------------------- files
def read_rows(path):
    if not path.exists():
        return []
    with path.open(newline="") as f:
        return list(csv.DictReader(f))


def write_rows(path, rows):
    with path.open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=HEADERS)
        w.writeheader()
        w.writerows(rows)


def year_chunks(start, end):
    """Split a long date range into one-year pieces so no request is too big."""
    s = dt.date.fromisoformat(start)
    e = dt.date.fromisoformat(end)
    while s < e:
        nxt = min(dt.date(s.year + 1, 1, 1), e)
        yield s.isoformat(), nxt.isoformat()
        s = nxt


def update_reservoir(res, today):
    csv_path = DATA / f"{res['slug']}.csv"
    rows = read_rows(csv_path)
    known = {r["Date"] for r in rows}
    if rows:
        last = max(known)
        # go back 10 days: new images sometimes arrive late in the catalogue
        start = (dt.date.fromisoformat(last) - dt.timedelta(days=10)).isoformat()
    else:
        start = FIRST_DATE

    zone = reservoir_outline(res)

    outline_path = OUTLINES / f"{res['slug']}.geojson"
    if not outline_path.exists():
        geo = zone.simplify(60).getInfo()
        outline_path.write_text(json.dumps({"type": "Feature", "properties": {"name": res["name"]}, "geometry": geo}))

    added = 0
    for a, b in year_chunks(start, today):
        print(f"  {res['name']}: {a} to {b}", flush=True)
        for date, water, clear in measure(zone, a, b):
            if date in known or clear is None or water is None:
                continue
            if clear < MIN_CLEAR_PERCENT:
                continue
            rows.append({"Date": date, "Water area (sq km)": f"{water:.3f}", "Clear sky (%)": f"{clear:.1f}"})
            known.add(date)
            added += 1

    rows.sort(key=lambda r: r["Date"])
    write_rows(csv_path, rows)
    print(f"  {res['name']}: {added} new dates, {len(rows)} in total", flush=True)
    return rows


def main():
    login()
    DATA.mkdir(parents=True, exist_ok=True)
    OUTLINES.mkdir(parents=True, exist_ok=True)
    reservoirs = json.loads((ROOT / "reservoirs.json").read_text())
    (ROOT / "docs" / "reservoirs.json").write_text(json.dumps(reservoirs, indent=2))
    today = (dt.date.today() + dt.timedelta(days=1)).isoformat()

    only = sys.argv[1:]  # optional: python update-data.py hidkal supa
    index = []
    for res in reservoirs:
        if only and res["slug"] not in only:
            continue
        print(f"Updating {res['name']}", flush=True)
        try:
            rows = update_reservoir(res, today)
        except Exception as err:  # keep going with the other reservoirs
            print(f"  FAILED: {err}", flush=True)
            rows = read_rows(DATA / f"{res['slug']}.csv")
        areas = [float(r["Water area (sq km)"]) for r in rows]
        index.append({
            "name": res["name"], "slug": res["slug"], "lat": res["lat"], "lon": res["lon"],
            "dates": len(rows),
            "latestDate": rows[-1]["Date"] if rows else None,
            "latestArea": areas[-1] if areas else None,
            "highestArea": max(areas) if areas else None,
        })

    if not only:
        (DATA / "index.json").write_text(json.dumps({
            "updated": dt.datetime.utcnow().strftime("%Y-%m-%d %H:%M UTC"),
            "reservoirs": index,
        }, indent=2))


if __name__ == "__main__":
    main()
