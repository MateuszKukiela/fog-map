#!/usr/bin/env node
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
// Self-hosted fog map: serves the page and pulls photo locations from Immich server-side,
// so the API key never reaches the browser and there's no CORS to configure.
//
//   IMMICH_URL=https://photos.example.com IMMICH_API_KEY=... node server.mjs
//
// Env:
//   IMMICH_URL, IMMICH_API_KEY   Optional starting values. Normally set in the page (⚙ Settings);
//                                what's saved there (DATA_DIR/settings.json) wins.
//   DATA_DIR=./data              Settings, uploaded location data and places (mount a volume here).
//   BASIC_AUTH=user:password     Optional login. Set it if the page is reachable by anyone but you:
//                                the page shows where you've been and where your photos were taken.
//   OWNTRACKS_AUTH=user:password Optional separate login for /api/owntracks only (the phone app), so the
//                                endpoint can skip a forward-auth proxy. Without it, BASIC_AUTH applies.
//   IMMICH_REFRESH_HOURS=6       After this long, Immich results are refreshed in the background
//                                (the saved copy is served meanwhile, so pages never wait for a sync).
//   PORT=8080
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { dayDetail, dayList, fogParts, nearestTown, pinTrips, searchTowns, summarize } from './analysis.mjs';
import { Analyzer } from './analyzer.mjs';
import { loadGeo } from './geo.mjs';
import { checkImmich, fetchImmichPhotos, normalizeUrl } from './immich.mjs';
import { encodePoints, Library, validatePlaces, validatePoints } from './library.mjs';

const { parse } = createRequire(import.meta.url)('./parser.js');

const PORT = process.env.PORT ? Number(process.env.PORT) : 8080;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const { IMMICH_URL, IMMICH_API_KEY, BASIC_AUTH, OWNTRACKS_AUTH } = process.env;
const REFRESH_MS = (Number(process.env.IMMICH_REFRESH_HOURS) || 6) * 3600 * 1000;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const IMMICH_CACHE_FILE = path.join(DATA_DIR, 'immich-cache.json');

// Current Immich connection. The key never leaves this process except toward Immich itself.
let immich = IMMICH_URL && IMMICH_API_KEY ? { url: normalizeUrl(IMMICH_URL), apiKey: IMMICH_API_KEY, source: 'env' } : null;

async function loadSettings() {
  try {
    const saved = JSON.parse(await readFile(SETTINGS_FILE, 'utf8'));
    // `immich: null` means disconnected on purpose, so env values don't come back after a restart.
    if ('immich' in saved) immich = saved.immich ? { ...saved.immich, source: 'ui' } : null;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Could not read settings:', err.message);
  }
}

async function saveSettings() {
  await mkdir(DATA_DIR, { recursive: true });
  const data = { immich: immich && { url: immich.url, apiKey: immich.apiKey } };
  await writeFile(SETTINGS_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
}

const OWNTRACKS_SOURCE = 'OwnTracks';
const publicSettings = () => {
  const src = library.sources.find((s) => s.name === OWNTRACKS_SOURCE);
  return {
    immich: { url: immich?.url || '', hasKey: !!immich, source: immich?.source || null },
    owntracks: {
      enabled: !!(expectedOwnTracks || expectedAuth),
      user: (OWNTRACKS_AUTH || BASIC_AUTH || '').split(':')[0],
      points: src?.points || 0,
      lastAt: src?.updatedAt || null,
    },
  };
};

const httpError = (status, message) => Object.assign(new Error(message), { status });

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw httpError(413, 'The upload is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req, limit = 10000) {
  const body = await readBody(req, limit);
  try {
    return JSON.parse(body.toString('utf8') || '{}');
  } catch {
    throw httpError(400, 'Invalid JSON');
  }
}

// Writes need a content type that a plain HTML form on another site can't send (CSRF).
function requireType(req, type) {
  if (!(req.headers['content-type'] || '').startsWith(type)) throw httpError(415, `Expected ${type}`);
}

const library = new Library(DATA_DIR);
const geo = loadGeo();
const MAX_UPLOAD_BYTES = 512e6; // a raw export file; JSON.parse needs it as one string (V8 caps strings at ~536 MB)
const NO_POINTS =
  'No location points found. Expected Timeline.json, location-history.json, Records.json, immich-photos.json or manual-places.json.';

// Everything the analysis reads: every stored file, the places, and the last Immich sync.
async function loadInputs() {
  const files = [];
  for (const s of library.sources) files.push({ id: s.id, name: s.name, blob: gunzipSync(await readFile(library.blobPath(s.id))) });
  return { files, places: library.places, immichJson: immich && cache ? cache.body : null };
}
const analyzer = new Analyzer({ load: loadInputs });
const sendJson = (res, status, body) => send(res, status, 'application/json', JSON.stringify(body));

// /api/sources[/<id>] and /api/places. Returns false when the path isn't one of them.
async function handleLibrary(req, res, pathname) {
  if (pathname === '/api/sources') {
    if (req.method === 'GET') return sendJson(res, 200, { sources: library.sources });
    if (req.method === 'POST') {
      // The raw export file; the server reads it. shortcut: parsed on the main thread, so a huge upload
      // delays other requests for a few seconds; move parsing to a worker if uploads get that big.
      requireType(req, 'application/json');
      let name = '';
      try {
        name = decodeURIComponent(req.headers['x-source-name'] || '').trim();
      } catch {}
      if (!name || name.length > 200) throw httpError(400, 'The file needs a name (up to 200 characters).');
      let json;
      try {
        json = JSON.parse((await readBody(req, MAX_UPLOAD_BYTES)).toString('utf8'));
      } catch (err) {
        throw err.status ? err : httpError(400, `${name} is not valid JSON.`);
      }
      let d;
      try {
        d = parse(json);
      } catch {
        throw httpError(400, NO_POINTS); // a recognized shape with broken entries
      }
      if (!d.lat.length) throw httpError(400, NO_POINTS);
      if (d.format === 'manual') {
        // A manual-places.json adds its places to the list (exact duplicates are skipped).
        const key = (p) => [p.name, p.lat, p.lng, p.date, p.to || ''].join('|');
        const have = new Set(library.places.map(key));
        const fresh = json.places.filter((p) => !have.has(key(p)));
        const [places, error] = validatePlaces([...library.places, ...fresh]);
        if (error) throw httpError(400, error);
        await library.setPlaces(places);
        analyzer.trigger('edit');
        return sendJson(res, 200, { places, added: fresh.length });
      }
      const blob = encodePoints(d);
      const invalid = validatePoints(blob);
      if (invalid) throw httpError(400, invalid);
      const source = await library.put(name, blob);
      analyzer.trigger('edit');
      return sendJson(res, 201, { source, sources: library.sources });
    }
    throw httpError(405, 'Method not allowed');
  }

  const m = /^\/api\/sources\/([0-9a-f-]{36})$/.exec(pathname);
  if (m) {
    const source = library.get(m[1]);
    if (!source) throw httpError(404, 'No such file.');
    if (req.method === 'DELETE') {
      await library.remove(source.id);
      analyzer.trigger('edit');
      return sendJson(res, 200, { sources: library.sources });
    }
    throw httpError(405, 'Method not allowed');
  }

  if (pathname === '/api/places') {
    if (req.method === 'GET') return sendJson(res, 200, { places: library.places });
    if (req.method === 'PUT') {
      requireType(req, 'application/json');
      const [places, error] = validatePlaces((await readJson(req, 2_000_000)).places);
      if (error) throw httpError(400, error);
      await library.setPlaces(places);
      analyzer.trigger('edit');
      return sendJson(res, 200, { places });
    }
    throw httpError(405, 'Method not allowed');
  }
  return false;
}

// POST {url, apiKey?, test?}: check the connection, and save it unless test.
async function updateImmich(req) {
  const input = await readJson(req);
  const url = String(input.url ?? ''),
    apiKey = String(input.apiKey ?? ''),
    test = input.test === true;
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    parsed = null;
  }
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
    return [400, { error: 'Enter the full Immich address, starting with https:// or http://' }];
  }
  const target = normalizeUrl(url);
  // The saved key is only reused for the same server, so changing the URL can't send it elsewhere.
  const key = apiKey.trim() || (immich && immich.url === target ? immich.apiKey : '');
  if (!key) return [400, { error: immich ? 'Enter the API key again for a different server.' : 'Enter your API key.' }];
  try {
    const { user } = await checkImmich({ url: target, apiKey: key });
    if (test) return [200, { ok: true, user }];
    immich = { url: target, apiKey: key, source: 'ui' };
    await saveSettings();
    resetImmich();
    return [200, { ok: true, user, ...publicSettings() }];
  } catch (err) {
    return [422, { error: err.message }];
  }
}

// Only these files are served; personal exports lying next to them never are.
const STATIC = {
  '/': 'index.html',
  ...Object.fromEntries(
    [
      'index.html',
      'app.js',
      'parser.js',
      'fog.js',
      'day.js',
      'icon.svg',
      'manifest.webmanifest',
      'vendor/maplibre-gl/maplibre-gl.js',
      'vendor/maplibre-gl/maplibre-gl.css',
    ].map((f) => ['/' + f, f]),
  ),
};
// iOS Safari kept running old scripts after an update even with no-cache, so index.html points at
// versioned URLs (a hash of the app files) and every release loads fresh ones.
const assetHash = createHash('sha256');
for (const f of new Set(Object.values(STATIC))) assetHash.update(await readFile(path.join(ROOT, f)));
const ASSET_VERSION = assetHash.digest('hex').slice(0, 10);
const versionAssets = (html) => html.toString().replace(/((?:src|href)=")([\w./-]+\.(?:js|css))"/g, `$1$2?v=${ASSET_VERSION}"`);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
};
// Static files are fixed for the life of the process (ASSET_VERSION already hashed them), so they're
// read and gzipped once: MapLibre alone is about 800 KB raw.
const withGzip = (body) => ({ body, gz: gzipSync(body) });
const STATIC_BODIES = new Map();
for (const f of new Set(Object.values(STATIC))) {
  const body = await readFile(path.join(ROOT, f));
  STATIC_BODIES.set(f, withGzip(f === 'index.html' ? versionAssets(body) : body));
}
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
};

const basic = (cred) => (cred ? Buffer.from('Basic ' + Buffer.from(cred).toString('base64')) : null);
const expectedAuth = basic(BASIC_AUTH);
const expectedOwnTracks = basic(OWNTRACKS_AUTH);
function authorized(req, expected) {
  if (!expected) return true;
  const got = Buffer.from(req.headers.authorization || '');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

// OwnTracks HTTP mode: one JSON message per POST; location messages become path points
// in the OwnTracks source. The app expects a JSON array back.
async function ownTracks(req) {
  if (req.method !== 'POST') throw httpError(405, 'Method not allowed');
  // A forward-auth proxy usually lets this path through, so never take points without a password.
  if (!expectedOwnTracks && !expectedAuth) throw httpError(403, 'Set OWNTRACKS_AUTH or BASIC_AUTH to accept phone locations.');
  requireType(req, 'application/json');
  const msg = await readJson(req, 100_000);
  if (msg._type !== 'location') return;
  const lat = Number(msg.lat),
    lng = Number(msg.lon),
    t = Number(msg.tst) * 1000;
  if (!(lat >= -90 && lat <= 90) || !(lng >= -180 && lng <= 180) || !Number.isFinite(t)) throw httpError(400, 'Invalid location.');
  await library.append(OWNTRACKS_SOURCE, [[lat, lng, t]]);
  analyzer.trigger('ping');
}

let cache = null; // { at, url, body }, also saved to IMMICH_CACHE_FILE so a restart doesn't mean a 15 s sync
let inflight = null;
let generation = 0; // bumped on every settings change so a slow old fetch can't overwrite new data
let immichError = null; // the last sync's error, shown in the panel
let immichPhotos = 0;

async function loadImmichCache() {
  try {
    const saved = JSON.parse(await readFile(IMMICH_CACHE_FILE, 'utf8'));
    if (immich && saved.url === immich.url) cache = saved;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Could not read the Immich cache:', err.message);
  }
}

function resetImmich() {
  generation++;
  cache = null;
  inflight = null;
  immichError = null;
  analyzer.trigger('edit');
  rm(IMMICH_CACHE_FILE, { force: true }).catch(() => {});
}

function syncImmich() {
  if (!inflight) {
    const started = Date.now();
    const gen = generation;
    inflight = fetchImmichPhotos({ url: immich.url, apiKey: immich.apiKey })
      .then(async (data) => {
        const body = JSON.stringify(data);
        if (gen === generation) {
          const changed = body !== cache?.body; // an unchanged sync keeps the snapshot, and every ETag
          cache = { at: Date.now(), url: immich.url, body };
          immichError = null;
          immichPhotos = data.photos.length;
          if (changed) analyzer.trigger('edit');
          await mkdir(DATA_DIR, { recursive: true })
            .then(() => writeFile(IMMICH_CACHE_FILE, JSON.stringify(cache), { mode: 0o600 }))
            .catch((err) => console.error('Could not save the Immich cache:', err.message));
        }
        console.log(`Immich: ${data.photos.length} geotagged photos in ${((Date.now() - started) / 1000).toFixed(1)} s`);
        return body;
      })
      .catch((err) => {
        if (gen === generation) immichError = err.message;
        throw err;
      })
      .finally(() => {
        if (gen === generation) inflight = null;
      });
  }
  return inflight;
}

// Serves the saved result right away and refreshes it in the background once it's stale;
// only the very first sync (or Sync now) makes the page wait.
function immichJson(force) {
  if (!cache || force) return syncImmich();
  if (Date.now() - cache.at >= REFRESH_MS) syncImmich().catch((err) => console.error('Immich:', err.message));
  return Promise.resolve(cache.body);
}

function send(res, status, type, body) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type, 'cache-control': 'no-cache' });
  res.end(body);
}

// A { body, gz } pair, gzipped when the browser takes it.
function sendGzip(req, res, type, { body, gz }, cacheControl = 'no-cache', extra = {}) {
  const zip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    ...extra,
    'content-type': type,
    'cache-control': cacheControl,
    vary: 'accept-encoding',
    ...(zip && { 'content-encoding': 'gzip' }),
  });
  res.end(zip ? gz : body);
}
let immichGzip = { body: null, gz: null }; // the last Immich JSON served, gzipped once per sync

// ---------- analysis endpoints: answers from the latest snapshot ----------

const ANALYSIS_PATHS = new Set(['/api/summary', '/api/fog', '/api/days', '/api/day', '/api/pin-trips']);
const processZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
let responses = { version: null, byTag: new Map() }; // gzipped answers for the current snapshot

function yearsParam(p) {
  const y = p.get('years') || '';
  if (y && !/^\d{4}(,\d{4})*$/.test(y)) throw httpError(400, 'years must look like 2024,2025.');
  return y ? new Set(y.split(',').map(Number)) : null;
}
function tzParam(p) {
  const tz = p.get('tz') || processZone;
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
  } catch {
    throw httpError(400, `Unknown time zone: ${tz}`);
  }
  return tz;
}
// Fog parts per snapshot and year selection. History is everything before this month (server zone),
// so phone pings only change recent; each part is served at an address with its content hash.
const fogCache = new WeakMap(); // snapshot -> Map(years -> { cutoff, history, recent })
const monthStart = () => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
};
function fogFor(snap, years) {
  if (!fogCache.has(snap)) fogCache.set(snap, new Map());
  const bySel = fogCache.get(snap);
  const key = years ? [...years].sort().join(',') : '';
  const cutoff = monthStart();
  let f = bySel.get(key);
  if (!f || f.cutoff !== cutoff) {
    const parts = fogParts(snap.data, snap.core, years, cutoff);
    const entry = (body) => ({ body, gz: null, hash: createHash('sha1').update(body).digest('hex').slice(0, 16) });
    f = { cutoff, history: entry(parts.history), recent: entry(parts.recent) };
    if (bySel.size >= 20) bySel.clear(); // year combinations someone clicked through; rebuilt on demand
    bySel.set(key, f);
  }
  return f;
}

function numParam(p, name, min, max) {
  const raw = p.get(name);
  const v = Number(raw);
  if (raw === null || raw === '' || !(v >= min && v <= max)) throw httpError(400, `${name} is missing or out of range.`);
  return v;
}

// Builds [type, body, extra headers] for one analysis request; throws httpError for bad input.
function analysisAnswer(snap, pathname, p) {
  const { data, core } = snap;
  const years = yearsParam(p);
  const json = (v) => ['application/json', JSON.stringify(v), {}];
  switch (pathname) {
    case '/api/summary': {
      const f = fogFor(snap, years);
      return json({
        version: snap.version,
        immichError,
        pending: analyzer.pending,
        parts: snap.parts,
        fog: { cutoff: f.cutoff, history: f.history.hash, recent: f.recent.hash },
        ...(years ? summarize(data, core, geo, years) : snap.summaryAll),
      });
    }
    case '/api/days':
      return json(dayList(data, core, years, tzParam(p)));
    case '/api/day': {
      const d = p.get('d');
      if (!/^-?\d+$/.test(d || '')) throw httpError(400, 'd must be a time in milliseconds.');
      const day = dayDetail(data, core, Number(d), tzParam(p), years);
      if (!day) throw httpError(404, 'No points on that day.');
      return json(day);
    }
    case '/api/pin-trips': {
      const pin = p.has('city')
        ? { city: numParam(p, 'city', 0, geo.CITIES.length - 1) }
        : { lat: numParam(p, 'lat', -90, 90), lng: numParam(p, 'lng', -180, 180) };
      return json(pinTrips(data, core, geo, pin, years, tzParam(p)));
    }
  }
}

// /api/fog?part=history|recent&years=&cutoff=&h=<hash from the summary>: the address names the
// content, so the browser keeps it for good. 409 when the data moved on since that summary.
function sendFogPart(req, res, snap, p) {
  const part = p.get('part');
  if (part !== 'history' && part !== 'recent') throw httpError(400, 'part must be history or recent.');
  const f = fogFor(snap, yearsParam(p));
  if (p.get('cutoff') !== String(f.cutoff) || p.get('h') !== f[part].hash)
    throw httpError(409, 'The data changed; load the summary again.');
  const entry = f[part];
  entry.gz ??= gzipSync(entry.body);
  sendGzip(req, res, 'application/octet-stream', entry, 'private, max-age=31536000, immutable');
}

async function handleAnalysis(req, res, url) {
  if (req.method !== 'GET') throw httpError(405, 'Method not allowed');
  const p = url.searchParams;
  if (url.pathname === '/api/towns') return sendJson(res, 200, searchTowns(geo, p.get('q') || ''));
  if (url.pathname === '/api/towns/near') {
    return sendJson(res, 200, nearestTown(geo, numParam(p, 'lat', -90, 90), numParam(p, 'lng', -180, 180), 30000));
  }
  const snap = await analyzer.current();
  if (url.pathname === '/api/fog') return sendFogPart(req, res, snap, p);
  // The Immich error and the fog's month cut change without a new snapshot, so they're part of the key.
  const state = `${snap.version}|${immichError || ''}|${analyzer.pending}|${monthStart()}`;
  if (responses.version !== state) responses = { version: state, byTag: new Map() };
  const hash = createHash('sha1')
    .update(state + url.pathname + url.search)
    .digest('hex')
    .slice(0, 12);
  const tag = `"${snap.version}-${hash}"`;
  if (req.headers['if-none-match'] === tag) {
    res.writeHead(304, { ...SECURITY_HEADERS, etag: tag, 'cache-control': 'no-cache' });
    return res.end();
  }
  let answer = responses.byTag.get(tag);
  if (!answer) {
    const [type, body, extra] = analysisAnswer(snap, url.pathname, p);
    answer = { type, extra, ...withGzip(Buffer.from(body)) };
    // One day is cheap to build; caching them would fill the cache that summary and fog need.
    if (url.pathname !== '/api/day' && responses.byTag.size < 50) responses.byTag.set(tag, answer);
  }
  sendGzip(req, res, answer.type, answer, 'no-cache', { ...answer.extra, etag: tag });
}

const server = http.createServer(async (req, res) => {
  // Health check for Docker/orchestrators: no login, no data.
  if (req.url === '/healthz') return send(res, 200, 'text/plain', 'ok');
  const isOwnTracks = req.url.split('?')[0] === '/api/owntracks';
  if (!authorized(req, isOwnTracks && expectedOwnTracks ? expectedOwnTracks : expectedAuth)) {
    res.writeHead(401, { ...SECURITY_HEADERS, 'www-authenticate': 'Basic realm="fog-map"' });
    return res.end();
  }
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return send(res, 400, 'text/plain', 'Bad request'); // e.g. GET //, which would otherwise crash the process
  }

  if (isOwnTracks) {
    try {
      await ownTracks(req);
      return sendJson(res, 200, []);
    } catch (err) {
      if (!err.status) console.error('OwnTracks:', err);
      return sendJson(res, err.status || 500, { error: err.status ? err.message : 'Could not save.' });
    }
  }

  if (url.pathname === '/api/settings' && req.method === 'GET') {
    return send(res, 200, 'application/json', JSON.stringify(publicSettings()));
  }

  if (url.pathname === '/api/settings/immich') {
    // JSON-only: a plain HTML form on another site can't send this content type (CSRF).
    if (!(req.headers['content-type'] || '').startsWith('application/json')) {
      return send(res, 415, 'application/json', '{"error":"Expected application/json"}');
    }
    try {
      if (req.method === 'POST') {
        const [status, body] = await updateImmich(req);
        return send(res, status, 'application/json', JSON.stringify(body));
      }
      if (req.method === 'DELETE') {
        immich = null;
        await saveSettings();
        resetImmich();
        return send(res, 200, 'application/json', JSON.stringify({ ok: true, ...publicSettings() }));
      }
    } catch (err) {
      console.error('Settings:', err.message);
      return send(
        res,
        err.status || 500,
        'application/json',
        JSON.stringify({ error: err.status ? err.message : 'Could not save settings' }),
      );
    }
    return send(res, 405, 'application/json', '{"error":"Method not allowed"}');
  }

  if (url.pathname === '/api/sources' || url.pathname.startsWith('/api/sources/') || url.pathname === '/api/places') {
    try {
      await handleLibrary(req, res, url.pathname);
    } catch (err) {
      if (!err.status) console.error('Library:', err);
      sendJson(res, err.status || 500, { error: err.status ? err.message : 'Could not save. Check the server log.' });
    }
    return;
  }

  if (ANALYSIS_PATHS.has(url.pathname) || url.pathname === '/api/towns' || url.pathname === '/api/towns/near') {
    try {
      await handleAnalysis(req, res, url);
    } catch (err) {
      if (!err.status) console.error('Analysis:', err);
      sendJson(res, err.status || 500, { error: err.status ? err.message : 'Could not compute. Check the server log.' });
    }
    return;
  }

  // Settings "Save" and "Sync now": wait for a sync and report the photo count.
  if (url.pathname === '/api/immich/sync') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
    if (!(req.headers['content-type'] || '').startsWith('application/json'))
      return sendJson(res, 415, { error: 'Expected application/json' });
    if (!immich) return sendJson(res, 404, { error: 'Immich not configured' });
    try {
      await syncImmich();
      return sendJson(res, 200, { photos: immichPhotos });
    } catch (err) {
      console.error('Immich:', err.message);
      return sendJson(res, 502, { error: err.message });
    }
  }

  if (url.pathname === '/api/immich') {
    if (!immich) return send(res, 404, 'application/json', '{"error":"Immich not configured"}');
    try {
      const body = await immichJson(url.searchParams.has('refresh'));
      if (immichGzip.body !== body) immichGzip = withGzip(body);
      return sendGzip(req, res, 'application/json', immichGzip);
    } catch (err) {
      console.error('Immich:', err.message);
      return send(res, 502, 'application/json', JSON.stringify({ error: err.message }));
    }
  }

  const file = STATIC[url.pathname];
  if (!file || req.method !== 'GET') return send(res, 404, 'text/plain', 'Not found');
  // index.html names each release's files by hash, so a versioned URL never changes.
  const cacheControl = url.searchParams.get('v') === ASSET_VERSION ? 'public, max-age=31536000, immutable' : 'no-cache';
  sendGzip(req, res, TYPES[path.extname(file)], STATIC_BODIES.get(file), cacheControl);
});

await loadSettings();
await loadImmichCache();
await library.load();
server.listen(PORT, () => {
  console.log(
    `fog-map on :${server.address().port}` +
      (immich ? `, Immich at ${immich.url}` : ', Immich not configured') +
      (expectedAuth ? ', login required' : ''),
  );
  if (!expectedAuth) console.warn('No BASIC_AUTH set: anyone who can reach this port can see your photo locations and change settings.');
  // Photos refresh on a timer, not on page visits; the first analysis runs right away.
  if (immich && (!cache || Date.now() - cache.at >= REFRESH_MS)) syncImmich().catch((err) => console.error('Immich:', err.message));
  setInterval(
    () => {
      if (immich) syncImmich().catch((err) => console.error('Immich:', err.message));
    },
    Math.min(REFRESH_MS, 2 ** 31 - 1),
  ).unref(); // setInterval fires every 1 ms past 2^31 ms (~24 days)
  analyzer.current().catch(() => {});
});

// Stop cleanly on `docker stop` / Ctrl-C instead of waiting to be killed.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    console.log(`${signal} received, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
    server.closeIdleConnections?.();
  });
}
