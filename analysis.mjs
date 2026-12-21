// Point classification and the panel numbers (countries, territories, cities, days abroad, pins),
// computed on the server. Moved from app.js unchanged in behavior; `geo` comes from geo.mjs.
import { createRequire } from 'node:module';

import { decodePoints } from './library.mjs';

const require = createRequire(import.meta.url);
const { buildSegments, distanceM, parse, merge } = require('./parser.js');
const { stats, mercX, mercY } = require('./fog.js');
const { byDay, track, smooth } = require('./day.js');

// ---------- countries (Natural Earth borders, countries.js) ----------

const COUNTRY_CELL_DEG = 0.01; // ~1 km lookup cache
const COAST_TOLERANCE_DEG = 0.05; // ~5 km: airports on reclaimed land, beaches, ferries
const MIN_COUNTRY_WEIGHT = 3; // 3 GPS points, or any visit/photo, so border noise doesn't add countries

function inPolygon(rings, x, y) {
  let inside = false;
  for (const r of rings) {
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
      const xi = r[i],
        yi = r[i + 1],
        xj = r[j],
        yj = r[j + 1];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

function countryAt(COUNTRIES, lng, lat) {
  for (let k = 0; k < COUNTRIES.length; k++) {
    const b = COUNTRIES[k].b;
    if (lng < b[0] || lng > b[2] || lat < b[1] || lat > b[3]) continue;
    for (const poly of COUNTRIES[k].p) if (inPolygon(poly, lng, lat)) return k;
  }
  return nearestCountry(COUNTRIES, lng, lat);
}

// Fallback for points just outside the simplified coastline.
function nearestCountry(COUNTRIES, lng, lat) {
  const tol = COAST_TOLERANCE_DEG;
  const sx = Math.cos((lat * Math.PI) / 180);
  let best = -1,
    bestD = tol * tol;
  for (let k = 0; k < COUNTRIES.length; k++) {
    const b = COUNTRIES[k].b;
    if (lng < b[0] - tol || lng > b[2] + tol || lat < b[1] - tol || lat > b[3] + tol) continue;
    for (const poly of COUNTRIES[k].p) {
      for (const r of poly) {
        for (let i = 2; i < r.length; i += 2) {
          const ax = (r[i - 2] - lng) * sx,
            ay = r[i - 1] - lat;
          const bx = (r[i] - lng) * sx,
            by = r[i + 1] - lat;
          const dx = bx - ax,
            dy = by - ay;
          const len = dx * dx + dy * dy;
          const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
          const d = (ax + t * dx) ** 2 + (ay + t * dy) ** 2;
          if (d < bestD) {
            bestD = d;
            best = k;
          }
        }
      }
    }
  }
  return best;
}

function classifyCountries(data, COUNTRIES) {
  const out = new Int16Array(data.lat.length);
  const cache = new Map();
  for (let i = 0; i < out.length; i++) {
    const ix = Math.floor(data.lng[i] / COUNTRY_CELL_DEG);
    const iy = Math.floor(data.lat[i] / COUNTRY_CELL_DEG);
    const key = ix * 100000 + iy;
    let k = cache.get(key);
    if (k === undefined) {
      k = countryAt(COUNTRIES, (ix + 0.5) * COUNTRY_CELL_DEG, (iy + 0.5) * COUNTRY_CELL_DEG);
      cache.set(key, k);
    }
    out[i] = k;
  }
  return out;
}

// Unrecognized states count as the country they're internationally part of (TCC still lists them separately).
const PART_OF = { 'Turkish Republic of Northern Cyprus': 'CY', Somaliland: 'SO' };
const countryOfs = new WeakMap();
const countryOf = (COUNTRIES) => {
  if (!countryOfs.has(COUNTRIES))
    countryOfs.set(
      COUNTRIES,
      COUNTRIES.map((c, k) => (PART_OF[c.n] ? COUNTRIES.findIndex((x) => x.c === PART_OF[c.n]) : k)),
    );
  return countryOfs.get(COUNTRIES);
};

function countCountries(data, core, geo, include) {
  const { countryIdx, airport } = core;
  const of = countryOf(geo.COUNTRIES);
  const weight = new Map();
  for (let i = 0; i < countryIdx.length; i++) {
    if ((include && !include[i]) || countryIdx[i] < 0 || airport[i]) continue;
    const k = of[countryIdx[i]];
    weight.set(k, (weight.get(k) || 0) + (data.kind[i] === 0 ? 1 : MIN_COUNTRY_WEIGHT));
  }
  return Array.from(weight)
    .filter(([, w]) => w >= MIN_COUNTRY_WEIGHT)
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => geo.COUNTRIES[k]);
}

// Home = the country index with the most distinct days in the data (airports ignored).
function detectHome(data, countryIdx, airport) {
  const days = new Map();
  for (let i = 0; i < countryIdx.length; i++) {
    const k = countryIdx[i],
      t = data.t[i];
    if (k < 0 || airport[i] || !Number.isFinite(t)) continue;
    if (!days.has(k)) days.set(k, new Set());
    days.get(k).add(localDay(t));
  }
  let home = -1,
    best = 0;
  for (const [k, set] of days)
    if (set.size > best) {
      best = set.size;
      home = k;
    }
  return home;
}

const DAY_MS = 86400000;
const FLIGHT_MPS = 70; // ~250 km/h: faster than any car/train, so the fix was taken from a plane
const MIN_STAY_MS = 3600000; // one day in a country counts if presence spans 1 h+ ...
const STAY_WINDOW_DAYS = 7; // ... or the country shows up again within a week
const MAX_GAP_FILL_DAYS = 5; // days without data between two days abroad still count as abroad
const TELEPORT_MPS = 300; // ~1080 km/h, faster than any airliner
const CLUSTER_M = 50000;

// Day number in the process zone (TZ).
const localDay = (t) => Math.floor((t - new Date(t).getTimezoneOffset() * 60000) / DAY_MS);

// 1 = point is inside an airport (airports.js). Airports still clear fog but never count as a
// country or a day abroad, so layovers don't add trips.
function airportMask(data, AIRPORTS) {
  const key = (cy, cx) => cy * 4000 + cx; // 0.1° buckets
  const grid = new Map();
  for (const a of AIRPORTS) {
    const k = key(Math.floor(a[0] * 10), Math.floor(a[1] * 10));
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(a);
  }
  const out = new Uint8Array(data.lat.length);
  for (let i = 0; i < out.length; i++) {
    const lat = data.lat[i],
      lng = data.lng[i];
    const cy = Math.floor(lat * 10),
      cx = Math.floor(lng * 10);
    search: for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const a of grid.get(key(cy + dy, cx + dx)) || []) {
          if (distanceM(lat, lng, a[0], a[1]) <= a[2] * 1000) {
            out[i] = 1;
            break search;
          }
        }
      }
    }
  }
  return out;
}

// 1 = keep, 0 = noise: points taken in flight, and one-off country appearances
// (flyovers, photos received from others, wrong timestamps).
function credibility(data, countryIdx, airport, home) {
  const n = data.lat.length;
  const ok = new Uint8Array(n).fill(1);

  const speed = (a, b) => {
    const dt = (data.t[b] - data.t[a]) / 1000;
    return dt > 0 ? distanceM(data.lat[a], data.lng[a], data.lat[b], data.lng[b]) / dt : 0;
  };
  const dist = (a, b) => distanceM(data.lat[a], data.lng[a], data.lat[b], data.lng[b]);

  // All timed fixes from every source (manual places are trusted, skipped).
  let timed = [];
  for (let i = 0; i < n; i++) if (data.kind[i] !== 4 && Number.isFinite(data.t[i])) timed.push(i);
  timed.sort((a, b) => data.t[a] - data.t[b]);

  // In flight: arrived and left at plane speed (GPS fixes and window photos alike).
  for (let j = 1; j < timed.length - 1; j++) {
    if (speed(timed[j - 1], timed[j]) > FLIGHT_MPS && speed(timed[j], timed[j + 1]) > FLIGHT_MPS) ok[timed[j]] = 0;
  }
  timed = timed.filter((i) => ok[i]);

  // Teleports: a small burst of fixes far away, with the same place before and after,
  // reached or left faster than any plane (Wi-Fi geolocation glitches, e.g. a night "in
  // Manchester" while asleep in Poland). Fixes are grouped into 50 km clusters in time order;
  // only the smaller side counts as the glitch, so a real trip isn't dropped because of
  // bogus jumps back home.
  const clusters = [];
  for (let j = 0; j < timed.length; j++) {
    const c = clusters[clusters.length - 1];
    if (c && dist(timed[c[0]], timed[j]) <= CLUSTER_M) c[1] = j;
    else clusters.push([j, j]);
  }
  const size = (c) => clusters[c][1] - clusters[c][0] + 1;
  for (let c = 1; c < clusters.length - 1; c++) {
    const prev = timed[clusters[c - 1][1]],
      first = timed[clusters[c][0]];
    const last = timed[clusters[c][1]],
      next = timed[clusters[c + 1][0]];
    if (dist(prev, next) > CLUSTER_M) continue;
    if (size(c) >= Math.min(size(c - 1), size(c + 1))) continue;
    if (Math.max(speed(prev, first), speed(last, next)) <= TELEPORT_MPS) continue;
    for (let j = clusters[c][0]; j <= clusters[c][1]; j++) ok[timed[j]] = 0;
  }

  const groups = new Map(); // country*1e5 + day -> {min, max, idx}
  const days = new Map(); // country -> Set(day)
  for (let i = 0; i < n; i++) {
    const k = countryIdx[i],
      t = data.t[i];
    // Hand-added places are trusted as-is: never grouped, so never dropped.
    if (!ok[i] || airport[i] || data.kind[i] === 4 || k < 0 || !Number.isFinite(t)) continue;
    const day = localDay(t);
    const key = k * 1e5 + day;
    let g = groups.get(key);
    if (!g) {
      g = { min: t, max: t, idx: [] };
      groups.set(key, g);
    }
    g.min = Math.min(g.min, t);
    g.max = Math.max(g.max, t);
    g.idx.push(i);
    if (!days.has(k)) days.set(k, new Set());
    days.get(k).add(day);
  }
  for (const [key, g] of groups) {
    const k = Math.floor(key / 1e5),
      day = key % 1e5;
    if (g.max - g.min >= MIN_STAY_MS || k === home) continue;
    let again = false;
    for (let d = 1; d <= STAY_WINDOW_DAYS && !again; d++) again = days.get(k).has(day - d) || days.get(k).has(day + d);
    if (!again) for (const i of g.idx) ok[i] = 0;
  }
  return ok;
}

// year -> days spent outside the home country, with short data gaps inside a trip filled in
function daysAbroadByYear(data, core) {
  const { countryIdx, credible, airport } = core;
  const abroad = new Set(),
    home = new Set();
  for (let i = 0; i < countryIdx.length; i++) {
    const k = countryIdx[i],
      t = data.t[i];
    if (!credible[i] || airport[i] || k < 0 || !Number.isFinite(t)) continue;
    (k === core.home ? home : abroad).add(localDay(t));
  }
  const sorted = Array.from(abroad).sort((a, b) => a - b);
  for (let j = 1; j < sorted.length; j++) {
    const a = sorted[j - 1],
      b = sorted[j];
    if (b - a - 1 > MAX_GAP_FILL_DAYS) continue;
    let wasHome = false;
    for (let d = a + 1; d < b && !wasHome; d++) wasHome = home.has(d);
    if (!wasHome) for (let d = a + 1; d < b; d++) abroad.add(d);
  }
  const years = new Map();
  for (const d of abroad) {
    const y = new Date(d * DAY_MS).getUTCFullYear();
    years.set(y, (years.get(y) || 0) + 1);
  }
  return years;
}

// ---------- Travelers' Century Club territories (tcc.js) ----------

function territoryAt(geo, lng, lat, k) {
  const key = k < 0 ? null : geo.COUNTRIES[k].c || geo.COUNTRIES[k].n;
  for (const [name, iso, b] of geo.TCC_RULES) {
    if (iso !== null && iso !== key) continue;
    if (lng >= b[0] && lng <= b[2] && lat >= b[1] && lat <= b[3]) return name;
  }
  return (key && geo.TCC_DEFAULT[key]) || null;
}

// Per point: index into territoryNames, -1 for none. Cached per ~1 km cell like countries.
function classifyTerritories(data, countryIdx, geo) {
  const names = [],
    index = new Map(),
    cache = new Map();
  const out = new Int16Array(data.lat.length);
  for (let i = 0; i < out.length; i++) {
    const ix = Math.floor(data.lng[i] / COUNTRY_CELL_DEG),
      iy = Math.floor(data.lat[i] / COUNTRY_CELL_DEG);
    const key = (ix * 100000 + iy) * 300 + countryIdx[i] + 1;
    let t = cache.get(key);
    if (t === undefined) {
      const name = territoryAt(geo, data.lng[i], data.lat[i], countryIdx[i]);
      if (name && !index.has(name)) {
        index.set(name, names.length);
        names.push(name);
      }
      t = name ? index.get(name) : -1;
      cache.set(key, t);
    }
    out[i] = t;
  }
  return { territory: out, territoryNames: names };
}

// Same noise rules as countries, but airport layovers count: the club counts transit stops.
function countTerritories(data, core, include) {
  const { territory } = core;
  const weight = new Map();
  for (let i = 0; i < territory.length; i++) {
    if ((include && !include[i]) || territory[i] < 0) continue;
    weight.set(territory[i], (weight.get(territory[i]) || 0) + (data.kind[i] === 0 ? 1 : MIN_COUNTRY_WEIGHT));
  }
  return Array.from(weight)
    .filter(([, w]) => w >= MIN_COUNTRY_WEIGHT)
    .sort((a, b) => b[1] - a[1])
    .map(([t]) => core.territoryNames[t]);
}

// ---------- cities (cities.js, 100k+ people) ----------

const CITY_BUCKET_DEG = 0.5;
// Visit radius grows with size: 3 km for 100k, ~9.5 km for 1M, capped at 20 km.
const cityRadiusM = (pop) => Math.min(20000, 3000 * Math.sqrt(pop / 1e5));

// Per point: index into CITIES of the largest city whose radius covers it, -1 for none.
function classifyCities(data, CITIES) {
  const bucket = (lat, lng) => Math.floor(lat / CITY_BUCKET_DEG) * 1000 + Math.floor(lng / CITY_BUCKET_DEG);
  const grid = new Map();
  CITIES.forEach((c, idx) => {
    const k = bucket(c[2], c[3]);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(idx);
  });
  const cache = new Map();
  const out = new Int16Array(data.lat.length);
  for (let i = 0; i < out.length; i++) {
    const lat = data.lat[i],
      lng = data.lng[i];
    const cell = Math.floor(lng / COUNTRY_CELL_DEG) * 100000 + Math.floor(lat / COUNTRY_CELL_DEG);
    let best = cache.get(cell);
    if (best === undefined) {
      best = -1;
      const by = Math.floor(lat / CITY_BUCKET_DEG),
        bx = Math.floor(lng / CITY_BUCKET_DEG);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          for (const idx of grid.get((by + dy) * 1000 + bx + dx) || []) {
            if (best >= 0 && idx > best) continue; // CITIES is largest-first
            const c = CITIES[idx];
            if (distanceM(lat, lng, c[2], c[3]) <= cityRadiusM(c[4])) best = idx;
          }
        }
      }
      cache.set(cell, best);
    }
    out[i] = best;
  }
  return out;
}

// Same noise rules as countries; airports don't count as visiting the city. Returns CITIES indexes.
function countCities(data, core, include) {
  const { city, airport } = core;
  const weight = new Map();
  for (let i = 0; i < city.length; i++) {
    if ((include && !include[i]) || city[i] < 0 || airport[i]) continue;
    weight.set(city[i], (weight.get(city[i]) || 0) + (data.kind[i] === 0 ? 1 : MIN_COUNTRY_WEIGHT));
  }
  return Array.from(weight)
    .filter(([, w]) => w >= MIN_COUNTRY_WEIGHT)
    .map(([c]) => c)
    .sort((a, b) => a - b);
}

// ---------- yellow pins: places you've really been that aren't a 100k+ city ----------

const PLACE_CELL_DEG = 0.05; // ~5 km
const PLACE_MERGE_M = 15000; // one pin per ~15 km area
const STOP_MS = 45 * 60000; // a yellow pin needs a real stop, not a drive-through ...
const PHOTO_STOP_MS = 15 * 60000; // ... or a shorter stop with a few photos (a viewpoint)
const STOP_GAP_MS = 2 * 3600000; // fixes further apart than this are separate passes

// Longest stay in a cell: a run of time-sorted fixes with small gaps. Two visit fixes in a row
// (start/end of one Timeline visit) always continue the run, so a night in a hotel counts.
function isStop(fixes) {
  if (fixes.manual) return true;
  fixes.sort((a, b) => a[0] - b[0]);
  let start = 0,
    photos = 0;
  for (let j = 0; j < fixes.length; j++) {
    if (j > 0 && fixes[j][0] - fixes[j - 1][0] > STOP_GAP_MS && !(fixes[j][1] === 1 && fixes[j - 1][1] === 1)) {
      start = j;
      photos = 0;
    }
    if (fixes[j][1] === 3) photos++;
    const span = fixes[j][0] - fixes[start][0];
    if (span >= STOP_MS || (span >= PHOTO_STOP_MS && photos >= 3)) return true;
  }
  return false;
}

const townGrids = new WeakMap();
export function nearestTown(geo, lat, lng, maxM) {
  let townGrid = townGrids.get(geo.TOWNS);
  if (!townGrid) {
    townGrid = new Map();
    for (const t of geo.TOWNS) {
      const k = Math.floor(t[2] / CITY_BUCKET_DEG) * 1000 + Math.floor(t[3] / CITY_BUCKET_DEG);
      if (!townGrid.has(k)) townGrid.set(k, []);
      townGrid.get(k).push(t);
    }
    townGrids.set(geo.TOWNS, townGrid);
  }
  let best = null,
    bestD = maxM;
  const by = Math.floor(lat / CITY_BUCKET_DEG),
    bx = Math.floor(lng / CITY_BUCKET_DEG);
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (const t of townGrid.get((by + dy) * 1000 + bx + dx) || []) {
        const d = distanceM(lat, lng, t[2], t[3]);
        if (d < bestD) {
          bestD = d;
          best = t;
        }
      }
    }
  }
  return best;
}

// Heaviest ~5 km cells first; each becomes a pin unless a city pin or another place pin is within 15 km.
// `cities` = countCities(include). Returns [name, cc, lat, lng].
function placePins(data, core, geo, include, cities) {
  const { city, airport } = core;
  const cells = new Map();
  for (let i = 0; i < data.lat.length; i++) {
    if ((include && !include[i]) || airport[i] || city[i] >= 0) continue;
    const key = Math.floor(data.lat[i] / PLACE_CELL_DEG) * 100000 + Math.floor(data.lng[i] / PLACE_CELL_DEG);
    const w = data.kind[i] === 0 ? 1 : MIN_COUNTRY_WEIGHT;
    const c = cells.get(key) || { w: 0, lat: 0, lng: 0, fixes: [] };
    c.w += w;
    c.lat += data.lat[i] * w;
    c.lng += data.lng[i] * w;
    if (data.kind[i] === 4) c.fixes.manual = true;
    else if (Number.isFinite(data.t[i])) c.fixes.push([data.t[i], data.kind[i]]);
    cells.set(key, c);
  }
  const taken = cities.map((id) => [geo.CITIES[id][2], geo.CITIES[id][3]]);
  const places = [];
  for (const c of [...cells.values()].sort((a, b) => b.w - a.w)) {
    if (c.w < MIN_COUNTRY_WEIGHT) break;
    if (!isStop(c.fixes)) continue;
    const lat = c.lat / c.w,
      lng = c.lng / c.w;
    if (taken.some(([a, b]) => distanceM(lat, lng, a, b) < PLACE_MERGE_M)) continue;
    taken.push([lat, lng]);
    const near = nearestTown(geo, lat, lng, PLACE_MERGE_M);
    const far = near || nearestTown(geo, lat, lng, 60000);
    places.push([near ? near[0] : far ? `near ${far[0]}` : 'Visited place', far ? far[1] : '', lat, lng]);
  }
  return places;
}

// ---------- public API ----------

export function analyze(data, geo) {
  const countryIdx = classifyCountries(data, geo.COUNTRIES);
  const airport = airportMask(data, geo.AIRPORTS);
  const home = detectHome(data, countryIdx, airport);
  const { territory, territoryNames } = classifyTerritories(data, countryIdx, geo);
  return {
    segments: buildSegments(data),
    countryIdx,
    airport,
    home,
    credible: credibility(data, countryIdx, airport, home),
    territory,
    territoryNames,
    city: classifyCities(data, geo.CITIES),
  };
}

// Credible points of the selected years (process zone); a null or empty set means all years.
export function includeFor(data, credible, years) {
  const include = credible.slice();
  if (years?.size) {
    for (let i = 0; i < include.length; i++) {
      const t = data.t[i];
      if (!(Number.isFinite(t) && years.has(new Date(t).getFullYear()))) include[i] = 0;
    }
  }
  return include;
}

const country = (c) => ({ code: c.c, name: c.n });

export function summarize(data, core, geo, years) {
  const include = includeFor(data, core.credible, years);
  const s = stats(data, core.segments, include);
  const cities = countCities(data, core, include);

  const yearOf = data.t.map((t) => (Number.isFinite(t) ? new Date(t).getFullYear() : 0));
  const allYears = Array.from(
    new Set(
      Array.from(data.t)
        .filter(Number.isFinite)
        .map((t) => new Date(t).getFullYear()),
    ),
  ).sort();
  const countriesByYear = {};
  for (const y of allYears)
    countriesByYear[y] = countCountries(
      data,
      core,
      geo,
      core.credible.map((ok, i) => (ok && yearOf[i] === y ? 1 : 0)),
    ).map(country);

  let bounds = null;
  if (data.lat.length) {
    bounds = [180, 90, -180, -90]; // w, s, e, n
    for (let i = 0; i < data.lat.length; i++) {
      if (data.lat[i] < bounds[1]) bounds[1] = data.lat[i];
      if (data.lat[i] > bounds[3]) bounds[3] = data.lat[i];
      if (data.lng[i] < bounds[0]) bounds[0] = data.lng[i];
      if (data.lng[i] > bounds[2]) bounds[2] = data.lng[i];
    }
  }

  const home = geo.COUNTRIES[core.home];
  return {
    home: home ? country(home) : null,
    range: s.first ? { first: s.first, last: s.last } : null,
    stats: { areaKm2: s.areaKm2, places: s.places, days: s.days, points: s.points },
    countries: countCountries(data, core, geo, include).map(country),
    territories: countTerritories(data, core, include),
    territoryTotal: geo.TCC_TOTAL,
    cities: cities.map((id) => {
      const [name, cc, lat, lng] = geo.CITIES[id];
      return { id, name, cc, lat, lng };
    }),
    placePins: placePins(data, core, geo, include, cities).map(([name, cc, lat, lng]) => ({ name, cc, lat, lng })),
    bounds,
    abroadByYear: Object.fromEntries([...daysAbroadByYear(data, core)].sort((a, b) => a[0] - b[0])),
    countriesByYear,
    allYears,
  };
}

const TRIP_GAP_DAYS = 2; // days this far apart are one trip
const MAX_TRIPS = 6;

// When you were at a pin ({city: CITIES index} or a place pin's {lat, lng}): days in `tz` with
// included points there, grouped into trips, newest first, as ['YYYY-MM-DD', 'YYYY-MM-DD'].
export function pinTrips(data, core, _geo, pin, years, tz) {
  const include = includeFor(data, core.credible, years);
  const at =
    pin.city !== undefined
      ? (i) => core.city[i] === pin.city
      : (i) => core.city[i] < 0 && distanceM(pin.lat, pin.lng, data.lat[i], data.lng[i]) < PLACE_MERGE_M;
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const dayOf = new Map(); // per 15 min: every zone offset is a multiple of 15 min
  const days = new Set();
  for (let i = 0; i < data.lat.length; i++) {
    if (!include[i] || core.airport[i] || !Number.isFinite(data.t[i]) || !at(i)) continue;
    const q = Math.floor(data.t[i] / 900000);
    if (!dayOf.has(q)) dayOf.set(q, Date.parse(fmt.format(data.t[i]) + 'T00:00:00Z') / DAY_MS);
    days.add(dayOf.get(q));
  }
  const trips = [];
  for (const day of [...days].sort((a, b) => a - b)) {
    const last = trips[trips.length - 1];
    if (last && day - last[1] <= TRIP_GAP_DAYS) last[1] = day;
    else trips.push([day, day]);
  }
  const iso = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10);
  return {
    trips: trips
      .reverse()
      .slice(0, MAX_TRIPS)
      .map(([a, b]) => [iso(a), iso(b)]),
    more: Math.max(0, trips.length - MAX_TRIPS),
  };
}

// ---------- day view: days in the viewer's zone `tz` ----------

const dayCache = new WeakMap(); // core -> Map('tz|years' -> byDay result), dropped with the snapshot
function daysOf(data, core, years, tz) {
  if (!dayCache.has(core)) dayCache.set(core, new Map());
  const byKey = dayCache.get(core);
  const key = tz + '|' + [...(years || [])].sort().join(',');
  if (!byKey.has(key)) byKey.set(key, byDay(data, includeFor(data, core.credible, years), tz));
  return byKey.get(key);
}

// Every day with points, ascending: { day: start of the day in tz (ms), km moved }.
export function dayList(data, core, years, tz) {
  return [...daysOf(data, core, years, tz)].sort((a, b) => a[0] - b[0]).map(([day, idx]) => ({ day, km: track(data, idx).km }));
}

// One day's track and smoothed line, or null when day `d` has no points.
export function dayDetail(data, core, d, tz, years) {
  const idx = daysOf(data, core, years, tz).get(d);
  if (!idx) return null;
  const tr = track(data, idx);
  const line = smooth(tr);
  const plain = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, ArrayBuffer.isView(v) ? Array.from(v) : v]));
  return { track: plain(tr), line: plain(line) };
}

// ---------- merging the sources ----------

export const IMMICH_PART = 'Immich (live)';

// All sources combined the way the page used to: files (index order), then places, then Immich.
// One part is used as-is; two or more go through merge(), which drops exact duplicates.
export function mergeInputs({ files, places, immichJson }) {
  const parts = files.map((f) => ({
    name: f.name,
    kind: 'file',
    id: f.id,
    data: decodePoints(Buffer.from(f.blob.buffer, f.blob.byteOffset, f.blob.byteLength)),
  }));
  if (places.length) parts.push({ name: 'Places', kind: 'places', data: parse({ source: 'manual', places }) });
  if (immichJson) parts.push({ name: IMMICH_PART, kind: 'immich', data: parse(JSON.parse(immichJson)) });
  const empty = { lat: new Float64Array(), lng: new Float64Array(), t: new Float64Array(), kind: new Uint8Array() };
  const merged = parts.length === 0 ? empty : parts.length === 1 ? parts[0].data : merge(parts.map((p) => p.data));
  const data = { lat: merged.lat, lng: merged.lng, t: merged.t, kind: merged.kind };
  return { data, parts: parts.map(({ data: d, ...p }) => ({ ...p, points: d.lat.length })) };
}

// ---------- fog geometry for the browser ----------

// The fog the page draws (included points, and segments with both ends included), in two parts so
// the browser can keep the big one: history (points before `cutoff`, or without a time) and recent.
// A segment that reaches into recent goes to recent, with its history end copied there.
// Each part, little-endian: u32 nPoints | u32 nSegs | f32 x × n | f32 y × n | u32 point index × 2·nSegs,
// x/y in Web Mercator 0..1 (f32 ≈ 2.4 m, finer than the top fog level).
export function fogParts(data, core, years, cutoff) {
  const include = includeFor(data, core.credible, years);
  const part = () => ({ at: new Int32Array(include.length).fill(-1), pts: [], segs: [] });
  const history = part(),
    recent = part();
  const add = (pt, i) => {
    if (pt.at[i] < 0) pt.at[i] = pt.pts.push(i) - 1;
    return pt.at[i];
  };
  // History in a fixed order (time, then position), so the same points give the same bytes however
  // the sources were merged: saving a source moves it to the end of the list.
  const old = [];
  for (let i = 0; i < include.length; i++) {
    if (!include[i]) continue;
    if (data.t[i] >= cutoff) add(recent, i);
    else old.push(i);
  }
  const tOf = (i) => (Number.isFinite(data.t[i]) ? data.t[i] : -Infinity);
  old.sort((i, j) => tOf(i) - tOf(j) || data.lat[i] - data.lat[j] || data.lng[i] - data.lng[j]);
  for (const i of old) add(history, i);
  const histSegs = [];
  for (let k = 0; k < core.segments.length; k += 2) {
    const a = core.segments[k],
      b = core.segments[k + 1];
    if (!include[a] || !include[b]) continue;
    if (history.at[a] >= 0 && history.at[b] >= 0) {
      const x = history.at[a],
        y = history.at[b];
      histSegs.push(x < y ? [x, y] : [y, x]);
    } else recent.segs.push(add(recent, a), add(recent, b));
  }
  histSegs.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  history.segs = histSegs.flat();
  const encode = ({ pts, segs }) => {
    const n = pts.length;
    const buf = Buffer.alloc(8 + n * 8 + segs.length * 4);
    buf.writeUInt32LE(n, 0);
    buf.writeUInt32LE(segs.length / 2, 4);
    const x = new Float32Array(buf.buffer, buf.byteOffset + 8, n);
    const y = new Float32Array(buf.buffer, buf.byteOffset + 8 + n * 4, n);
    pts.forEach((i, j) => {
      x[j] = mercX(data.lng[i]);
      y[j] = mercY(data.lat[i]);
    });
    new Uint32Array(buf.buffer, buf.byteOffset + 8 + n * 8, segs.length).set(segs);
    return buf;
  };
  return { history: encode(history), recent: encode(recent) };
}

// ---------- town search (Places dialog) ----------

// Letters NFD can't split.
const FOLD = { ø: 'o', æ: 'ae', œ: 'oe', ß: 'ss', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i' };
const norm = (s) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[øæœßłđðþı]/g, (c) => FOLD[c]);
const searchIndexes = new WeakMap();

// Up to 8 towns whose name (or a word in it) starts with q: exact name first, then capitals, then bigger.
export function searchTowns(geo, q) {
  if (!searchIndexes.has(geo.TOWNS)) {
    searchIndexes.set(
      geo.TOWNS,
      geo.TOWNS.map((t) => [norm(t[0]), t]),
    );
  }
  const nq = norm(String(q).trim());
  if (nq.length < 2) return [];
  const hits = [];
  for (const [name, t] of searchIndexes.get(geo.TOWNS)) {
    const at = name.indexOf(nq);
    if (at === 0 || (at > 0 && name[at - 1] === ' ')) hits.push([t, (name === nq ? 4 : 0) + (at === 0 ? 2 : 0) + t[5], t[4]]);
  }
  hits.sort((a, b) => b[1] - a[1] || b[2] - a[2]);
  return hits.slice(0, 8).map((h) => h[0]);
}
