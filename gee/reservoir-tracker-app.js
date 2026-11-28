/*
 * Reservoir Water Spread Tracker
 * --------------------------------
 * How to use:
 *   1. Open https://code.earthengine.google.com
 *   2. Paste this whole file into the script area and press "Run".
 *   3. Pick a reservoir (or draw your own area), choose dates, press "Calculate".
 *
 * What it does, in plain words:
 *   - Finds the reservoir outline automatically. It looks at the JRC Global
 *     Surface Water "maximum extent" map (every place that was ever water from
 *     1984 to 2021) and keeps the biggest water body touching the dam.
 *   - Takes every Sentinel-2 satellite picture of that area (one every ~5 days).
 *   - Hides cloudy pixels using Google's Cloud Score+ product.
 *   - Marks a pixel as water when the water index MNDWI is above a threshold.
 *     MNDWI = (Green - Shortwave infrared) / (Green + Shortwave infrared).
 *     Water reflects green light but absorbs shortwave infrared, so water gives
 *     a positive value and land a negative value.
 *   - Adds up the water pixels to get the water spread area in square km.
 *   - Keeps only dates where most of the reservoir was cloud free, because a
 *     cloudy picture would wrongly show less water.
 */

// ---------------------------------------------------------------------------
// 1. Reservoir list. Points are the dam locations. "Search radius" must be big
//    enough to hold the whole reservoir including its upstream arms.
// ---------------------------------------------------------------------------
var RESERVOIRS = [
  {name: 'Linganamakki (Sharavathi)', lat: 14.1756, lon: 74.8463, radiusKm: 45},
  {name: 'Supa (Kali)', lat: 15.2761, lon: 74.5267, radiusKm: 30},
  {name: 'Hidkal (Ghataprabha)', lat: 16.1431, lon: 74.6428, radiusKm: 30},
  {name: 'Almatti (Krishna)', lat: 16.3310, lon: 75.8880, radiusKm: 70},
  {name: 'Tungabhadra', lat: 15.2690, lon: 76.3360, radiusKm: 40},
  {name: 'Krishna Raja Sagara (Kaveri)', lat: 12.4240, lon: 76.5726, radiusKm: 25}
];
var DRAWN = 'My own area (draw it on the map)';

// Settings that rarely need changing
var CLOUD_SCORE_LIMIT = 0.60;   // Cloud Score+ value; higher means clearer
var ANALYSIS_SCALE = 20;        // metres; Sentinel-2 shortwave band is 20 m
var DAM_SEARCH_METRES = 2000;   // how far from the dam point to look for water

// ---------------------------------------------------------------------------
// 2. Core functions (the "science" part)
// ---------------------------------------------------------------------------

// Find the reservoir outline from the JRC maximum water extent.
function findReservoirOutline(res) {
  var dam = ee.Geometry.Point([res.lon, res.lat]);
  var box = dam.buffer(res.radiusKm * 1000).bounds();
  var everWater = ee.Image('JRC/GSW1_4/GlobalSurfaceWater')
    .select('max_extent').selfMask();
  var polygons = everWater.reduceToVectors({
    geometry: box,
    scale: 30,
    geometryType: 'polygon',
    eightConnected: true,
    maxPixels: 1e10,
    tileScale: 4
  });
  var nearDam = polygons.filterBounds(dam.buffer(DAM_SEARCH_METRES))
    .map(function (f) { return f.set('area', f.geometry().area(100)); })
    .sort('area', false);
  // If nothing is found (wrong point), fall back to a 3 km circle.
  var outline = ee.Feature(ee.Algorithms.If(
    nearDam.size().gt(0), nearDam.first(), ee.Feature(dam.buffer(3000))
  ));
  return outline.geometry();
}

// One cloud-masked Sentinel-2 mosaic per day (a reservoir can sit on two tiles).
function dailyImages(zone, start, end) {
  var s2 = ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
    .filterBounds(zone)
    .filterDate(start, end)
    .linkCollection(ee.ImageCollection('GOOGLE/CLOUD_SCORE_PLUS/V1/S2_HARMONIZED'), ['cs_cdf']);
  var days = s2.aggregate_array('system:time_start')
    .map(function (t) { return ee.Date(t).format('YYYY-MM-dd'); })
    .distinct()
    .sort();
  return ee.ImageCollection(days.map(function (d) {
    var day = ee.Date.parse('YYYY-MM-dd', d);
    return s2.filterDate(day, day.advance(1, 'day')).mosaic()
      .set('system:time_start', day.millis())
      .set('Date', d);
  }));
}

// Water and clear-sky maps for one image.
function waterMaps(img, waterThreshold) {
  var clear = img.select('cs_cdf').gte(CLOUD_SCORE_LIMIT).unmask(0);
  var mndwi = img.normalizedDifference(['B3', 'B11']);
  var water = mndwi.gt(waterThreshold).and(clear).unmask(0);
  return {clear: clear, water: water, mndwi: mndwi};
}

// Measure water area (sq km) and clear sky (%) for every date.
function measureAll(zone, start, end, waterThreshold) {
  var zoneArea = zone.area(10).divide(1e6);
  var pixelArea = ee.Image.pixelArea().divide(1e6);  // sq km per pixel
  return dailyImages(zone, start, end).map(function (img) {
    var m = waterMaps(img, waterThreshold);
    var sums = ee.Image.cat(
      m.water.multiply(pixelArea).rename('water'),
      m.clear.multiply(pixelArea).rename('clear')
    ).reduceRegion({
      reducer: ee.Reducer.sum(),
      geometry: zone,
      scale: ANALYSIS_SCALE,
      maxPixels: 1e10,
      tileScale: 4
    });
    return ee.Feature(null, {
      'Date': img.get('Date'),
      'system:time_start': img.get('system:time_start'),
      'Water area sq km': ee.Number(sums.get('water')),
      'Clear sky percent': ee.Number(sums.get('clear')).divide(zoneArea).multiply(100)
    });
  });
}

// ---------------------------------------------------------------------------
// 3. User interface
// ---------------------------------------------------------------------------
var today = ee.Date(Date.now());
var defaultEnd = today.format('YYYY-MM-dd').getInfo();
var defaultStart = today.advance(-2, 'year').format('YYYY-MM-dd').getInfo();

var panel = ui.Panel({style: {width: '420px', padding: '8px'}});
ui.root.insert(0, panel);

var heading = {fontSize: '20px', fontWeight: 'bold', margin: '4px 8px'};
var small = {fontSize: '12px', color: '#555', margin: '2px 8px'};

panel.add(ui.Label('Reservoir Water Spread Tracker', heading));
panel.add(ui.Label(
  'Measures how much area a reservoir covers with water on each Sentinel-2 ' +
  'satellite date (about every 5 days since 2019). Cloudy dates are left out.',
  small));

var names = RESERVOIRS.map(function (r) { return r.name; }).concat([DRAWN]);
var reservoirSelect = ui.Select({items: names, value: names[0], style: {stretch: 'horizontal'}});
panel.add(ui.Label('1. Pick a reservoir', {fontWeight: 'bold', margin: '10px 8px 0 8px'}));
panel.add(reservoirSelect);

panel.add(ui.Label('2. Choose the date range (year-month-day)', {fontWeight: 'bold', margin: '10px 8px 0 8px'}));
var startBox = ui.Textbox({value: defaultStart, style: {width: '120px'}});
var endBox = ui.Textbox({value: defaultEnd, style: {width: '120px'}});
panel.add(ui.Panel([ui.Label('From'), startBox, ui.Label('To'), endBox],
  ui.Panel.Layout.flow('horizontal')));

panel.add(ui.Label('3. Fine tuning (the defaults usually work)', {fontWeight: 'bold', margin: '10px 8px 0 8px'}));
var clearSlider = ui.Slider({min: 50, max: 100, value: 80, step: 5, style: {stretch: 'horizontal'}});
panel.add(ui.Label('Minimum clear sky over the reservoir (%)', small));
panel.add(clearSlider);
var waterSlider = ui.Slider({min: -0.3, max: 0.3, value: 0, step: 0.05, style: {stretch: 'horizontal'}});
panel.add(ui.Label('Water index threshold (MNDWI above this value counts as water)', small));
panel.add(waterSlider);

var runButton = ui.Button({label: 'Calculate', style: {stretch: 'horizontal'}});
panel.add(runButton);
var status = ui.Label('', {color: '#b35900', margin: '4px 8px'});
panel.add(status);
var chartHolder = ui.Panel();
panel.add(chartHolder);
var summary = ui.Label('', {whiteSpace: 'pre', fontSize: '12px', margin: '4px 8px'});
panel.add(summary);
var exportButton = ui.Button({label: 'Export table to Google Drive (CSV)', style: {stretch: 'horizontal', shown: false}});
panel.add(exportButton);
panel.add(ui.Label(
  'Tip: click any point on the chart to see that day\'s satellite picture ' +
  'and water map. Use the expand icon on the chart to download the numbers.',
  small));

// Drawing tools for "my own area"
var drawingTools = Map.drawingTools();
drawingTools.setShown(false);
reservoirSelect.onChange(function (value) {
  if (value === DRAWN) {
    drawingTools.setShown(true);
    drawingTools.setShape('polygon');
    drawingTools.draw();
    status.setValue('Draw a polygon around the water body on the map, then press Calculate.');
  } else {
    drawingTools.setShown(false);
    status.setValue('');
  }
});

// ---------------------------------------------------------------------------
// 4. What happens when you press Calculate
// ---------------------------------------------------------------------------
var lastResults = null;
var lastImages = null;
var lastZone = null;
var lastThreshold = 0;

function getZone() {
  var choice = reservoirSelect.getValue();
  if (choice === DRAWN) {
    if (drawingTools.layers().length() === 0) { return null; }
    return drawingTools.layers().get(0).toGeometry();
  }
  var res = RESERVOIRS.filter(function (r) { return r.name === choice; })[0];
  return findReservoirOutline(res);
}

function showDay(millis) {
  var day = ee.Date(millis);
  var img = lastImages.filterDate(day, day.advance(1, 'day')).first();
  var m = waterMaps(ee.Image(img), lastThreshold);
  var dateText = day.format('d MMM YYYY').getInfo();
  Map.layers().reset();
  Map.addLayer(ee.Image(img).clip(lastZone.bounds().buffer(3000)),
    {bands: ['B4', 'B3', 'B2'], min: 0, max: 3000}, 'Satellite picture ' + dateText);
  Map.addLayer(m.water.selfMask().clip(lastZone), {palette: ['1f78ff']}, 'Water ' + dateText);
  Map.addLayer(m.clear.eq(0).selfMask().clip(lastZone), {palette: ['ff9900']}, 'Cloud ' + dateText, false);
  Map.addLayer(ee.FeatureCollection([ee.Feature(lastZone)]).style({color: 'ff0000', fillColor: '00000000', width: 2}),
    {}, 'Reservoir outline');
}

runButton.onClick(function () {
  var zone = getZone();
  if (zone === null) {
    status.setValue('Please draw an area on the map first.');
    return;
  }
  var start = startBox.getValue();
  var end = endBox.getValue();
  var minClear = clearSlider.getValue();
  lastThreshold = waterSlider.getValue();
  lastZone = zone;
  lastImages = dailyImages(zone, start, end);

  status.setValue('Working... a two year range takes about 1 to 3 minutes.');
  chartHolder.clear();
  summary.setValue('');
  exportButton.style().set('shown', false);

  Map.layers().reset();
  Map.centerObject(zone, 10);
  Map.addLayer(ee.Image('JRC/GSW1_4/GlobalSurfaceWater').select('occurrence').clip(zone.bounds().buffer(3000)),
    {min: 0, max: 100, palette: ['ffffff', 'ffbbbb', '0000ff']}, 'How often water was here 1984 to 2021 (%)', false);
  Map.addLayer(ee.FeatureCollection([ee.Feature(zone)]).style({color: 'ff0000', fillColor: '00000000', width: 2}),
    {}, 'Reservoir outline');

  var all = measureAll(zone, start, end, lastThreshold);
  var good = all.filter(ee.Filter.gte('Clear sky percent', minClear));
  lastResults = good;

  ee.Dictionary({
    rows: good.reduceColumns(ee.Reducer.toList(3), ['system:time_start', 'Water area sq km', 'Clear sky percent']).get('list'),
    total: all.size(),
    zoneArea: zone.area(10).divide(1e6)
  }).evaluate(function (out, error) {
    if (error) {
      status.setValue('Something went wrong: ' + error);
      return;
    }
    var rows = out.rows;
    if (rows.length === 0) {
      status.setValue('No clear dates found in ' + out.total + ' satellite dates. ' +
        'Try a longer range or lower the clear sky slider.');
      return;
    }
    status.setValue('');

    var table = {
      cols: [{id: 'd', label: 'Date', type: 'date'},
             {id: 'a', label: 'Water area (sq km)', type: 'number'}],
      rows: rows.map(function (r) {
        var d = new Date(r[0]);
        return {c: [{v: 'Date(' + d.getUTCFullYear() + ',' + d.getUTCMonth() + ',' + d.getUTCDate() + ')'},
                    {v: Math.round(r[1] * 100) / 100}]};
      })
    };
    var chart = ui.Chart(table, 'LineChart', {
      title: reservoirSelect.getValue() + ': water spread area',
      hAxis: {title: 'Date', format: 'MMM yyyy'},
      vAxis: {title: 'Water area (sq km)'},
      pointSize: 4,
      lineWidth: 1,
      legend: {position: 'none'},
      colors: ['1f78ff']
    });
    chart.onClick(function (x) { if (x) { showDay(x); } });
    chartHolder.add(chart);

    var areas = rows.map(function (r) { return r[1]; });
    var latest = rows[rows.length - 1];
    var maxA = Math.max.apply(null, areas);
    var minA = Math.min.apply(null, areas);
    var fmt = function (n) { return (Math.round(n * 10) / 10).toFixed(1); };
    summary.setValue(
      'Reservoir outline area (largest ever water spread): ' + fmt(out.zoneArea) + ' sq km\n' +
      'Clear dates used: ' + rows.length + ' of ' + out.total + '\n' +
      'Latest clear date: ' + new Date(latest[0]).toISOString().slice(0, 10) +
      '  ->  ' + fmt(latest[1]) + ' sq km (' + fmt(100 * latest[1] / maxA) + '% of the highest in this period)\n' +
      'Highest in this period: ' + fmt(maxA) + ' sq km\n' +
      'Lowest in this period: ' + fmt(minA) + ' sq km');
    exportButton.style().set('shown', true);
    showDay(latest[0]);
  });
});

exportButton.onClick(function () {
  Export.table.toDrive({
    collection: lastResults,
    description: 'ReservoirWaterArea',
    fileFormat: 'CSV',
    selectors: ['Date', 'Water area sq km', 'Clear sky percent']
  });
  status.setValue('Export created. Open the "Tasks" tab (top right) and press "Run".');
});

Map.setOptions('HYBRID');
Map.setCenter(75.5, 14.5, 7);
