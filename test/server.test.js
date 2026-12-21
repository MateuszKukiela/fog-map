// End-to-end tests for server.mjs against a fake Immich server.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const KEY = 'good-key';
const AUTH = 'Basic ' + Buffer.from('me:pw').toString('base64');

// Fake Immich: /api/users/me plus two pages of /api/search/metadata; rejects other keys.
// Set server.failSearch to make photo searches fail.
function startImmich() {
  const server = http.createServer((req, res) => {
    if (server.failSearch && req.url !== '/api/users/me') {
      res.writeHead(500);
      return res.end('{"message":"Immich is down"}');
    }
    if (req.headers['x-api-key'] !== KEY) {
      res.writeHead(401);
      return res.end('{"message":"Invalid API key"}');
    }
    if (req.url === '/api/users/me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"name":"Test User"}');
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const item = (lat, lng, t) => ({ fileCreatedAt: t, exifInfo: { latitude: lat, longitude: lng, dateTimeOriginal: t } });
      const page = JSON.parse(body || '{}').page;
      const out =
        page === 1
          ? { assets: { items: [item(52.23, 21.01, '2024-01-01T10:00:00Z'), item(null, null, '2024-01-02T10:00:00Z')], nextPage: '2' } }
          : { assets: { items: [item(35.34, 33.32, '2024-05-01T10:00:00Z')], nextPage: null } };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function startApp(env) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.mjs')], {
    env: { ...process.env, PORT: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => {
      const m = /fog-map on :(\d+)/.exec(String(d));
      if (m) resolve({ child, base: `http://127.0.0.1:${m[1]}` });
    });
    child.on('exit', (code) => reject(new Error(`server exited with ${code}`)));
  });
}

test('server', async (t) => {
  const immich = await startImmich();
  const immichUrl = `http://127.0.0.1:${immich.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fog-map-'));
  const { child, base } = await startApp({ DATA_DIR: dataDir, BASIC_AUTH: 'me:pw', OWNTRACKS_AUTH: 'phone:pw2', TZ: 'Europe/Warsaw' });
  t.after(() => {
    child.kill();
    immich.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const req = (p, opts = {}) => fetch(base + p, { ...opts, headers: { authorization: AUTH, ...opts.headers } });
  const json = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const settings = async (body, method) => {
    const res = await req('/api/settings/immich', method ? { ...json(body), method } : json(body));
    return [res.status, await res.json()];
  };

  await t.test('health check needs no login', async () => {
    const res = await fetch(base + '/healthz');
    assert.equal(res.status, 200);
  });

  await t.test('everything else needs the login', async () => {
    assert.equal((await fetch(base + '/')).status, 401);
    assert.equal(
      (await fetch(base + '/', { headers: { authorization: 'Basic ' + Buffer.from('me:nope').toString('base64') } })).status,
      401,
    );
    const res = await req('/');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  });

  await t.test('serves only the app files', async () => {
    for (const p of [
      '/index.html',
      '/app.js',
      '/icon.svg',
      '/manifest.webmanifest',
      '/vendor/maplibre-gl/maplibre-gl.js',
      '/vendor/maplibre-gl/maplibre-gl.css',
    ]) {
      assert.equal((await req(p)).status, 200, p);
    }
    const html = await (await req('/')).text();
    const versioned = /src="app\.js\?v=([0-9a-f]{10})"/.exec(html);
    assert.ok(versioned, 'scripts get a versioned URL');
    assert.match(html, /href="vendor\/maplibre-gl\/maplibre-gl\.css\?v=/);
    const asset = await req('/app.js?v=' + versioned[1]);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('cache-control'), /immutable/, 'versioned files are cached');
    assert.equal(asset.headers.get('content-encoding'), 'gzip');
    assert.equal((await req('/')).headers.get('cache-control'), 'no-cache', 'the page itself is not');
    assert.equal((await req('/app.js?v=old')).headers.get('cache-control'), 'no-cache');
    for (const p of ['/Timeline.json', '/server.mjs', '/package.json', '/../server.mjs', '/data/settings.json']) {
      assert.equal((await req(p)).status, 404, p);
    }
  });

  await t.test('starts unconfigured', async () => {
    assert.deepEqual(await (await req('/api/settings')).json(), {
      immich: { url: '', hasKey: false, source: null },
      owntracks: { enabled: true, user: 'phone', points: 0, lastAt: null },
    });
    assert.equal((await req('/api/immich')).status, 404);
  });

  await t.test('an empty library analyzes to zeros', async () => {
    const s = await (await req('/api/summary')).json();
    assert.equal(s.stats.points, 0);
    assert.deepEqual([s.countries, s.parts], [[], []]);
    for (const part of ['history', 'recent']) {
      const fog = Buffer.from(await (await req(`/api/fog?part=${part}&cutoff=${s.fog.cutoff}&h=${s.fog[part]}`)).arrayBuffer());
      assert.deepEqual([fog.length, fog.readUInt32LE(0)], [8, 0]);
    }
  });

  await t.test('rejects bad input with readable errors', async () => {
    assert.deepEqual(await settings({ url: immichUrl }), [400, { error: 'Enter your API key.' }]);
    assert.equal((await settings({ url: 'ftp://x', apiKey: KEY }))[0], 400);
    assert.deepEqual(await settings({ url: immichUrl, apiKey: 'wrong' }), [422, { error: 'Immich rejected the API key.' }]);
    const [status, body] = await settings({ url: 'http://127.0.0.1:1', apiKey: KEY });
    assert.equal(status, 422);
    assert.match(body.error, /Can't reach/);
  });

  await t.test('refuses non-JSON requests (cross-site form posts)', async () => {
    const res = await req('/api/settings/immich', {
      method: 'POST',
      body: 'url=http://evil',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    assert.equal(res.status, 415);
  });

  await t.test('test connection does not save', async () => {
    assert.deepEqual(await settings({ url: immichUrl, apiKey: KEY, test: true }), [200, { ok: true, user: 'Test User' }]);
    assert.equal((await (await req('/api/settings')).json()).immich.hasKey, false);
  });

  await t.test('save stores the key server-side only', async () => {
    const [status, body] = await settings({ url: immichUrl + '/', apiKey: KEY });
    assert.equal(status, 200);
    assert.deepEqual(body.immich, { url: immichUrl, hasKey: true, source: 'ui' });
    assert.ok(!JSON.stringify(await (await req('/api/settings')).json()).includes(KEY));
    const file = path.join(dataDir, 'settings.json');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).immich.apiKey, KEY);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  await t.test('serves photo locations from Immich', async () => {
    const res = await req('/api/immich');
    assert.equal(res.headers.get('content-encoding'), 'gzip');
    const body = await res.json();
    assert.equal(body.source, 'immich');
    assert.deepEqual(
      body.photos.map((p) => [p.lat, p.lng]),
      [
        [52.23, 21.01],
        [35.34, 33.32],
      ],
    );
    const cacheFile = path.join(dataDir, 'immich-cache.json');
    assert.equal(JSON.parse(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).body).photos.length, 2, 'saved for restarts');
    if (process.platform !== 'win32') assert.equal(fs.statSync(cacheFile).mode & 0o777, 0o600);
  });

  await t.test('saved key is reused only for the same server', async () => {
    assert.equal((await settings({ url: immichUrl }))[0], 200);
    assert.deepEqual(await settings({ url: 'http://evil.example' }), [400, { error: 'Enter the API key again for a different server.' }]);
  });

  const upload = (name, body, type = 'application/json') =>
    req('/api/sources', { method: 'POST', body, headers: { 'content-type': type, 'x-source-name': encodeURIComponent(name) } });
  const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name));
  // Stored points of a source, read back from the data dir (u32 n | f64 lat | f64 lng | f64 t | u8 kind).
  const stored = (id) => require('node:zlib').gunzipSync(fs.readFileSync(path.join(dataDir, 'sources', id + '.bin.gz')));
  const summary = async (q = '') => (await req('/api/summary' + q)).json();
  // Waits until the analysis includes every change so far (the server debounces changes by ~2 s).
  const settled = async () => {
    for (let i = 0; i < 100; i++) {
      const s = await summary();
      if (!s.pending) return s;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('the analysis never caught up');
  };

  await t.test('stores uploaded export files and analyzes them', async () => {
    assert.deepEqual(await (await req('/api/sources')).json(), { sources: [] });
    await settled();
    const res = await upload('Timeline.json', fixture('android-timeline.json'));
    assert.equal((await summary()).pending, true, 'the upload is not in the snapshot yet');
    assert.equal(res.status, 201);
    const { source } = await res.json();
    assert.equal(source.name, 'Timeline.json');
    assert.ok(source.points > 0);
    assert.equal(stored(source.id).readUInt32LE(0), source.points);

    const s = await settled();
    assert.ok(s.countries.length > 0);
    assert.deepEqual(
      s.parts.map((p) => [p.name, p.kind]),
      [['Timeline.json', 'file']],
    );
  });

  await t.test('same file name replaces the earlier upload', async () => {
    await upload('Timeline.json', fixture('takeout-records.json'));
    const { sources } = await (await req('/api/sources')).json();
    assert.equal(sources.length, 1);
  });

  await t.test('a dropped manual-places.json adds places, skipping duplicates', async () => {
    const file = JSON.stringify({ source: 'manual', places: [{ name: 'Oslo', lat: 59.9, lng: 10.7, date: '2019-06-01' }] });
    const first = await upload('manual-places.json', file);
    assert.equal(first.status, 200);
    assert.equal((await first.json()).added, 1);
    assert.equal((await (await upload('manual-places.json', file)).json()).added, 0);
    assert.equal((await (await req('/api/places')).json()).places.length, 1);
    await req('/api/places', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ places: [] }) });
  });

  await t.test('rejects bad uploads and cross-site posts', async () => {
    assert.equal((await upload('x.json', 'not json')).status, 400);
    assert.equal((await upload('x.json', JSON.stringify({ locations: [null] }))).status, 400, 'known shape, broken entries');
    assert.equal((await fetch(base + '//', { headers: { authorization: AUTH } })).status, 400);
    const empty = await upload('x.json', JSON.stringify({ hello: 1 }));
    assert.equal(empty.status, 400);
    assert.match((await empty.json()).error, /No location points found/);
    assert.equal((await upload('', fixture('android-timeline.json'))).status, 400);
    assert.equal((await upload('x.json', fixture('android-timeline.json'), 'text/plain')).status, 415);
    assert.equal((await upload('x.json', Buffer.alloc(29), 'application/octet-stream')).status, 415, 'the old binary upload is gone');
    assert.equal((await req('/api/sources/00000000-0000-0000-0000-000000000000', { method: 'DELETE' })).status, 404);
  });

  await t.test('serves the analysis: summary, fog, days, one day, pin trips', async () => {
    const s = await settled();
    const fogUrl = (part, h = s.fog[part]) => `/api/fog?part=${part}&cutoff=${s.fog.cutoff}&h=${h}`;
    const dayInServerZone = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Warsaw', day: 'numeric' }).format(s.fog.cutoff);
    assert.equal(dayInServerZone, '1', 'history ends at the start of a month, in the server zone');
    let total = 0;
    for (const part of ['history', 'recent']) {
      const fog = await req(fogUrl(part));
      assert.equal(fog.status, 200);
      assert.equal(fog.headers.get('content-encoding'), 'gzip');
      assert.equal(fog.headers.get('cache-control'), 'private, max-age=31536000, immutable');
      const buf = Buffer.from(await fog.arrayBuffer());
      const n = buf.readUInt32LE(0),
        segs = buf.readUInt32LE(4);
      assert.equal(buf.length, 8 + n * 8 + segs * 8);
      for (let k = 0; k < segs * 2; k++) assert.ok(buf.readUInt32LE(8 + n * 8 + k * 4) < n);
      total += n;
    }
    assert.equal(total, s.stats.points, 'the fixtures are all before this month: no copied segment ends');
    assert.equal((await req(fogUrl('history', '0000000000000000'))).status, 409, 'a hash from an older summary');
    assert.equal((await req('/api/fog?part=everything')).status, 400);
    assert.equal((await summary()).fog.history, s.fog.history, 'same data, same address');

    const days = await (await req('/api/days?tz=Europe/Warsaw')).json();
    assert.ok(days.length > 0 && days.every((d) => Number.isFinite(d.day) && d.km >= 0));
    const day = await (await req(`/api/day?tz=Europe/Warsaw&d=${days[0].day}`)).json();
    assert.ok(day.track.t.length > 0 && day.line.t.length > 0);
    assert.equal((await req('/api/day?tz=Europe/Warsaw&d=0')).status, 404);

    if (s.cities.length) {
      const trips = await (await req(`/api/pin-trips?city=${s.cities[0].id}&tz=Europe/Warsaw`)).json();
      assert.ok(trips.trips.length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(trips.trips[0][0]));
    }
  });

  await t.test('rejects bad query params; a year without data is empty, not an error', async () => {
    for (const q of [
      '/api/summary?years=abc',
      '/api/days?tz=Mars/Base',
      '/api/day?d=yesterday',
      '/api/pin-trips?lat=95&lng=0',
      '/api/towns/near?lat=1',
    ]) {
      const res = await req(q);
      assert.equal(res.status, 400, q);
      assert.equal(typeof (await res.json()).error, 'string');
    }
    const s = await summary('?years=1999');
    assert.equal(s.stats.points, 0);
    assert.deepEqual(s.countries, []);
  });

  await t.test('searches towns', async () => {
    assert.equal((await (await req('/api/towns?q=warsa')).json())[0][0], 'Warsaw');
    assert.equal((await (await req('/api/towns/near?lat=52.23&lng=21.01')).json())[0], 'Warsaw');
    assert.deepEqual(await (await req('/api/towns?q=w')).json(), []);
  });

  await t.test('no longer serves the geography files', async () => {
    for (const f of ['/countries.js', '/towns.js', '/cities.js', '/airports.js', '/tcc.js']) assert.equal((await req(f)).status, 404, f);
    assert.equal((await req('/parser.js')).status, 200);
  });

  await t.test('deletes a file', async () => {
    const { sources } = await (await req('/api/sources')).json();
    const res = await req('/api/sources/' + sources[0].id, { method: 'DELETE' });
    assert.deepEqual(await res.json(), { sources: [] });
    assert.equal(fs.readdirSync(path.join(dataDir, 'sources')).length, 0);
  });

  await t.test('stores and validates places', async () => {
    const put = (places) =>
      req('/api/places', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ places }) });
    const good = [
      { name: ' San Marino ', lat: 43.9, lng: 12.4, date: '2015-07-20' },
      { name: 'London', lat: 51.5, lng: -0.1, date: '2010-11-08', to: '2010-11-21' },
    ];
    assert.equal((await put(good)).status, 200);
    assert.deepEqual((await (await req('/api/places')).json()).places[0], { name: 'San Marino', lat: 43.9, lng: 12.4, date: '2015-07-20' });
    for (const bad of [
      [{ name: '', lat: 1, lng: 1, date: '2015-01-01' }],
      [{ name: 'X', lat: 99, lng: 1, date: '2015-01-01' }],
      [{ name: 'X', lat: 1, lng: 1, date: '20.07.2015' }],
      [{ name: 'X', lat: 1, lng: 1, date: '2015-02-01', to: '2015-01-01' }],
    ]) {
      assert.equal((await put(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await (await req('/api/places')).json()).places.length, 2);
  });

  await t.test('OwnTracks appends phone locations to a source', async () => {
    const PHONE = 'Basic ' + Buffer.from('phone:pw2').toString('base64');
    const post = (msg, authorization = PHONE) =>
      fetch(base + '/api/owntracks', {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify(msg),
      });
    assert.equal((await post({ _type: 'location', lat: 1, lon: 2, tst: 1 }, AUTH)).status, 401);
    assert.equal((await fetch(base + '/', { headers: { authorization: PHONE } })).status, 401);
    const first = await post({ _type: 'location', lat: 52.2, lon: 21.0, tst: 1700000000, acc: 5 });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), []);
    await Promise.all([
      post({ _type: 'location', lat: 52.3, lon: 21.1, tst: 1700000060 }),
      post({ _type: 'location', lat: 52.4, lon: 21.2, tst: 1700000120 }),
    ]);
    assert.equal((await post({ _type: 'lwt', tst: 1 })).status, 200);
    assert.equal((await post({ _type: 'location', lat: 95, lon: 0, tst: 1 })).status, 400);
    const { sources } = await (await req('/api/sources')).json();
    const src = sources.find((s) => s.name === 'OwnTracks');
    assert.equal(src.points, 3);
    const back = stored(src.id);
    assert.equal(back.readUInt32LE(0), 3);
    assert.equal(back.readDoubleLE(4), 52.2);
    assert.equal(back.readDoubleLE(4 + 2 * 3 * 8), 1700000000000);
    assert.equal(back.length, 4 + 3 * 25);
    const { owntracks } = await (await req('/api/settings')).json();
    assert.equal(owntracks.points, 3);
    assert.ok(!JSON.stringify(owntracks).includes('pw2'));
  });

  await t.test('Sync now adds Immich photos; a failed sync shows in the summary', async () => {
    const ok = await req('/api/immich/sync', { method: 'POST', headers: { 'content-type': 'application/json' } });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { photos: 2 });
    const s = await settled();
    assert.ok(s.parts.some((p) => p.kind === 'immich'));
    assert.equal(s.immichError, null);

    immich.failSearch = true;
    const bad = await req('/api/immich/sync', { method: 'POST', headers: { 'content-type': 'application/json' } });
    immich.failSearch = false;
    assert.equal(bad.status, 502);
    assert.equal(typeof (await summary()).immichError, 'string');
  });

  await t.test('disconnect deletes the key', async () => {
    const res = await req('/api/settings/immich', { method: 'DELETE', headers: { 'content-type': 'application/json' } });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).immich, null);
    assert.equal((await req('/api/immich')).status, 404);
    assert.ok(!fs.existsSync(path.join(dataDir, 'immich-cache.json')), 'saved photos are deleted too');
  });
});
