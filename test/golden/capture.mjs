// Dev tool: freezes what the browser-side code of a git ref computes for a data dir, as golden JSON.
//   node test/golden/capture.mjs [<dataDir>] <out.json> [--ref main] [--max-years N] [--timing timing.json]
// Without <dataDir> it uses the fixture data. Needs local Chrome and internet (the page waits for the base map style).
// Runs the page under TZ=Europe/Warsaw (everything) and TZ=America/New_York (only `days`).
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFixtureDir } from './fixture-data.mjs';

// `node --test` also runs every file under test/; this one is a dev tool, not a test.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args.splice(args.indexOf(name), 2)[1] : fallback);
const ref = opt('--ref', 'main');
const maxYears = Number(opt('--max-years', Infinity));
const timingFile = opt('--timing');
const [a, b] = args;
const dataDir = b ? a : await buildFixtureDir();
const outFile = b || a;
if (!outFile) throw new Error('usage: capture.mjs [<dataDir>] <out.json> [--ref main] [--max-years N] [--timing f]');

// Runs in the page; `__fm` is injected into the copy's app.js. Returns one selection's numbers.
const PAGE = `(() => {
  const { state, applyFilter, countCountries, countTerritories, countCities, placePins, tripLines, daysAbroadByYear, stats, distanceM, PLACE_MERGE_M, map } = window.__fm;
  const round = (x) => Math.round(x * 1e6) / 1e6;
  const select = (years) => {
    state.years = new Set(years);
    applyFilter();
    const inc = state.include;
    const s = stats(state.data, state.segments, inc);
    const feats = map.getSource('pins').serialize().data.features;
    const pinTrips = {};
    for (const f of feats.slice(0, 3)) {
      const p = f.properties, [lng, lat] = f.geometry.coordinates;
      pinTrips[p.name] = tripLines(p.kind === 'city'
        ? (i) => state.city[i] === p.ci
        : (i) => state.city[i] < 0 && distanceM(lat, lng, state.data.lat[i], state.data.lng[i]) < PLACE_MERGE_M);
    }
    return {
      stats: { areaKm2: round(s.areaKm2), places: s.places, days: s.days, points: s.points },
      home: COUNTRIES[state.home]?.c ?? null,
      countries: countCountries(inc).map((c) => c.c),
      territories: countTerritories(inc),
      cities: countCities(inc).map((c) => c[0]),
      placePins: feats.filter((f) => f.properties.kind === 'place').map((f) => [f.properties.name, f.properties.cc, f.properties.lat, f.geometry.coordinates[0]]),
      pinTrips,
    };
  };
  const years = state.allYears.slice().reverse().slice(0, ${maxYears === Infinity ? 'Infinity' : maxYears});
  const out = { tz: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: Intl.DateTimeFormat().resolvedOptions().locale, lang: navigator.language, selections: { all: select([]) } };
  for (const y of years) out.selections[String(y)] = select([y]);
  if (years.length > 1) out.selections[[years[1], years[0]].join(',')] = select([years[1], years[0]]);
  state.years = new Set();
  applyFilter();
  const yearOf = state.data.t.map((t) => (Number.isFinite(t) ? new Date(t).getFullYear() : 0));
  out.abroadByYear = Object.fromEntries([...daysAbroadByYear()].sort((p, q) => p[0] - q[0]));
  out.countriesByYear = Object.fromEntries(state.allYears.map((y) => [y, countCountries(state.credible.map((ok, i) => (ok && yearOf[i] === y ? 1 : 0))).map((c) => c.c)]));
  out.days = [...FogDay.byDay(state.data, state.include)].sort((p, q) => p[0] - q[0]).map(([d, idx]) => [d, round(FogDay.track(state.data, idx).km)]);
  return out;
})()`;

async function capture(tz, src, wantTiming) {
  const procs = [];
  const tmp = await mkdtemp(path.join(tmpdir(), 'fog-chrome-'));
  try {
    const sport = 8099,
      dport = 9333;
    const env = {
      ...process.env,
      TZ: tz,
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      DATA_DIR: dataDir,
      PORT: String(sport),
      BASIC_AUTH: '',
    };
    const server = spawn('node', ['server.mjs'], { cwd: src, env, stdio: 'ignore' });
    procs.push(server);
    const chrome = spawn(
      CHROME,
      [
        '--headless=new',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--lang=en-US',
        `--remote-debugging-port=${dport}`,
        `--user-data-dir=${path.join(tmp, 'profile')}`,
        'about:blank',
      ],
      { env, stdio: 'ignore' },
    );
    procs.push(chrome);

    let tabs;
    for (let i = 0; i < 100 && !tabs; i++) {
      await sleep(200);
      tabs = await fetch(`http://127.0.0.1:${dport}/json`).then(
        (r) => r.json(),
        () => null,
      );
    }
    const ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    let id = 0;
    const pending = new Map(),
      requests = new Map();
    let bytes = 0,
      count = 0;
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id) pending.get(m.id)?.(m);
      if (m.method === 'Network.requestWillBeSent') requests.set(m.params.requestId, m.params.request.url);
      if (m.method === 'Network.loadingFinished' && requests.get(m.params.requestId)?.startsWith(`http://127.0.0.1:${sport}/`)) {
        bytes += m.params.encodedDataLength;
        count++;
      }
    };
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const n = ++id;
        pending.set(n, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
        ws.send(JSON.stringify({ id: n, method, params }));
      });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };

    await send('Network.enable');
    await send('Network.setCacheDisabled', { cacheDisabled: true });
    await send('Emulation.setTimezoneOverride', { timezoneId: tz });
    await send('Emulation.setLocaleOverride', { locale: 'en-US' });
    await send('Runtime.enable');
    for (let i = 0; i < 50; i++) {
      if (
        await fetch(`http://127.0.0.1:${sport}/`).then(
          (r) => r.ok,
          () => false,
        )
      )
        break;
      await sleep(100);
    }
    const t0 = Date.now();
    await send('Page.navigate', { url: `http://127.0.0.1:${sport}/` });
    let ready = false;
    while (!ready && Date.now() - t0 < 300000) {
      await sleep(50);
      ready = await evaluate(
        '!!(window.__fm && window.__fm.state.include && window.__fm.map.getSource("pins") && document.body.classList.contains("has-data"))',
      ).catch(() => false);
    }
    if (!ready) throw new Error('page never finished loading data');
    const timing = { ms: Date.now() - t0, bytes, requests: count };
    const result = await evaluate(PAGE);
    if (!result.locale.startsWith('en-US') || !result.lang.startsWith('en-US'))
      throw new Error(`page locale is ${result.locale}/${result.lang}, wanted en-US`);
    if (result.tz !== tz) throw new Error(`page timezone is ${result.tz}, wanted ${tz}`);
    ws.close();
    return { result, timing: wantTiming ? timing : undefined };
  } finally {
    for (const p of procs) p.kill();
    await sleep(500);
    await rm(tmp, { recursive: true, force: true });
  }
}

// Copy of the ref with the app internals exposed.
const src = await mkdtemp(path.join(tmpdir(), 'fog-src-'));
try {
  const archive = spawnSync('git', ['archive', ref], { cwd: ROOT, maxBuffer: 1 << 30 });
  if (archive.status !== 0) throw new Error(`git archive ${ref} failed`);
  const untar = spawnSync('tar', ['-x', '-C', src], { input: archive.stdout });
  if (untar.status !== 0) throw new Error('tar failed');
  const appFile = path.join(src, 'app.js');
  const code = await readFile(appFile, 'utf8');
  const end = code.lastIndexOf('})();');
  const expose =
    'window.__fm = { state, map, applyFilter, countCountries, countTerritories, countCities, placePins, tripLines, daysAbroadByYear, stats, distanceM, PLACE_MERGE_M };\n';
  await writeFile(appFile, code.slice(0, end) + expose + code.slice(end));

  const warsaw = await capture('Europe/Warsaw', src, !!timingFile);
  const newYork = await capture('America/New_York', src, false);
  const { selections, abroadByYear, countriesByYear, days } = warsaw.result;
  const golden = {
    locale: 'en-US',
    ...selections,
    abroadByYear,
    countriesByYear,
    days: { 'Europe/Warsaw': days, 'America/New_York': newYork.result.days },
  };
  await writeFile(outFile, JSON.stringify(golden, null, 2) + '\n');
  if (timingFile) await writeFile(timingFile, JSON.stringify(warsaw.timing, null, 2) + '\n');
  console.log(`wrote ${outFile} (keys: ${Object.keys(selections).join(' | ')})`);
} finally {
  await rm(src, { recursive: true, force: true });
}
