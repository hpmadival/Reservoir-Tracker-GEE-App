# Reservoir Water Spread Tracker

Measures the **water surface area of reservoirs** from Sentinel-2 satellite pictures using Google Earth Engine.
It has two parts:

1. **An Earth Engine app** (`gee/reservoir-tracker-app.js`). You paste it into the Earth Engine Code Editor, pick a reservoir and a date range, and get a chart and maps.
2. **A self-updating website.** Every Monday, GitHub Actions runs `scripts/update-data.py`, measures any new satellite dates, saves them as CSV files, and the website in `docs/` shows the results.

Reservoirs included: Linganamakki, Supa, Hidkal, Almatti, Tungabhadra and Krishna Raja Sagara (Karnataka).

---

## How it works, in plain words

| Step | What happens | Data used |
|---|---|---|
| 1. Find the reservoir | Take every place that was ever water from 1984 to 2021, and keep the biggest water body touching the dam. This becomes the reservoir outline. | JRC Global Surface Water, maximum extent |
| 2. Get pictures | Collect every Sentinel-2 picture of the outline (one about every 5 days, from 2019). Join tiles taken on the same day into one picture. | Sentinel-2 surface reflectance |
| 3. Remove clouds | Hide pixels that Cloud Score+ marks as cloud or shadow (score below 0.6). | Google Cloud Score+ |
| 4. Find water | Work out the water index **MNDWI = (Green − Shortwave infrared) / (Green + Shortwave infrared)**. Water absorbs shortwave infrared, so water pixels are above 0 and land pixels are below 0. | Sentinel-2 bands B3 and B11 |
| 5. Measure | Add up the area of the water pixels inside the outline, in square kilometres. | |
| 6. Keep only good dates | Skip dates where less than 80% of the reservoir was cloud free, because hidden water would make the area look too small. | |

**Limits to keep in mind**
- The monsoon months (June to September) often have no clear pictures, so there are gaps in the record. Sentinel-1 radar, which sees through clouds, could fill these gaps (a good next step).
- Water **area** is not water **volume**. They rise and fall together, and if you have an area–capacity table for a reservoir you can convert one to the other.
- Very thin or shallow edges, floating weeds, and dark hill shadows can confuse the water index. The threshold slider in the app lets you test this.

---

## Step 1. Run it in Google Earth Engine (2 minutes)

1. Open **https://code.earthengine.google.com** and sign in with your Earth Engine account.
2. Click **New → File**, give it a name such as `reservoir-tracker`.
3. Copy everything from [`gee/reservoir-tracker-app.js`](gee/reservoir-tracker-app.js) and paste it in.
4. Press **Run**. A panel appears on the left.
5. Pick a reservoir, keep the dates, press **Calculate**. Two years takes about 1 to 3 minutes.
6. Click any point on the chart to see that day's picture and water map. Use the chart's expand icon to download the numbers, or the **Export** button to save a CSV to Google Drive.

To study a water body that is not in the list, choose **My own area** and draw a polygon around it.

**Publish it as a public app (optional):** in the Code Editor click **Apps → New App**, choose your Cloud project, and publish. You get a link anyone can open without an Earth Engine account.

---

## Step 2. Turn on the website (GitHub Pages)

1. In this repository on GitHub, open **Settings → Pages**.
2. Under **Build and deployment**, choose **Deploy from a branch**, branch **main**, folder **/docs**, and save.
3. After a minute the site is live at `https://<your-username>.github.io/reservoir-water-tracker/`.

Until Step 3 is done, the site says "No data yet".

---

## Step 3. Let GitHub run Earth Engine every week

GitHub needs its own Earth Engine login. That login is a **service account** (a robot account) from your Google Cloud project.

1. Open **https://console.cloud.google.com** and select the Cloud project you use for Earth Engine.
2. Go to **IAM & Admin → Service Accounts → Create service account**. Name it, for example, `reservoir-bot`.
3. Give it two roles: **Earth Engine Resource Viewer** and **Service Usage Consumer**. Finish.
4. Open the new account, go to **Keys → Add key → Create new key → JSON**. A `.json` file downloads. Keep it private and never upload it into the repository.
5. In this GitHub repository open **Settings → Secrets and variables → Actions → New repository secret** and add two secrets. GitHub only allows capital letters and underscores in secret names, so they must be typed exactly like this:
   - `EE_SERVICE_ACCOUNT_KEY`: paste the whole content of the JSON file.
   - `EE_PROJECT`: your Cloud project ID (for example `my-earth-engine-project`).
6. Open the **Actions** tab, choose **Update reservoir data**, and press **Run workflow**.
   The first run measures everything since 2019 and can take 20 to 60 minutes. Later weekly runs take a few minutes.

After it finishes, the CSV files appear in `docs/data/` and the website shows the charts.

---

## Run the updater on your own computer or in Colab

```bash
pip install earthengine-api
export EE_PROJECT=your-cloud-project-id
python scripts/update-data.py            # all reservoirs
python scripts/update-data.py hidkal     # just one
```

It opens the normal Earth Engine sign-in the first time.

---

## Add another reservoir

Add a line to `reservoirs.json`:

```json
{"name": "Bhadra", "slug": "bhadra", "lat": 13.70, "lon": 75.63, "radiusKm": 30}
```

- `lat` and `lon`: a point on the dam.
- `radiusKm`: big enough to hold the whole reservoir, including its long upstream arms.
- `slug`: a short file name with no spaces.

Add the same reservoir to the `RESERVOIRS` list at the top of `gee/reservoir-tracker-app.js` if you want it in the app's dropdown too.

---

## Folder guide

| Path | What it is |
|---|---|
| `gee/reservoir-tracker-app.js` | The Earth Engine Code Editor app |
| `scripts/update-data.py` | The weekly updater (same method as the app) |
| `reservoirs.json` | The list of reservoirs |
| `.github/workflows/update-data.yml` | Tells GitHub to run the updater every Monday |
| `docs/index.html` | The website |
| `docs/data/*.csv` | Measured water area for each reservoir (Date, Water area in sq km, Clear sky in %) |
| `docs/data/outlines/*.geojson` | Reservoir outlines for the website map |

## Data credits

- Sentinel-2: European Space Agency, Copernicus programme
- Cloud Score+: Google
- Global Surface Water: Pekel et al. (2016), *Nature* 540, 418–422, European Commission Joint Research Centre
