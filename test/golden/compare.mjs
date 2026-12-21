// Checks analysis.mjs against a golden captured from the old browser code (capture.mjs).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { before, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { analyze, dayDetail, dayList, pinTrips, summarize } from '../../analysis.mjs';
import { loadGeo } from '../../geo.mjs';
import { decodePoints, Library } from '../../library.mjs';

const { parse, merge } = createRequire(import.meta.url)('../../parser.js');

// The page's part order: files in sources.json order, then places (app.js loadLibrary).
export async function loadDataDir(dir) {
  const lib = new Library(dir);
  await lib.load();
  const parts = [];
  for (const s of lib.sources) parts.push(decodePoints(gunzipSync(await readFile(lib.blobPath(s.id)))));
  if (lib.places.length) parts.push(parse({ source: 'manual', places: lib.places }));
  return parts.length === 1 ? parts[0] : merge(parts);
}

const NOT_SELECTIONS = new Set(['locale', 'abroadByYear', 'countriesByYear', 'days']);
const yearsOf = (key) => (key === 'all' ? null : new Set(key.split(',').map(Number)));

// Old tripLines text, from the day strings pinTrips returns.
const fmtDay = (day) =>
  new Date(day + 'T00:00:00Z').toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
const tripText = ({ trips, more }) => [
  ...trips.map(([a, b]) => (a === b ? fmtDay(a) : `${fmtDay(a)} – ${fmtDay(b)}`)),
  ...(more > 0 ? [`+ ${more} earlier trips`] : []),
];

export function testAgainstGolden(golden, getDir) {
  const geo = loadGeo();
  let data, core;
  before(async () => {
    data = await loadDataDir(await getDir());
    core = analyze(data, geo);
  });

  for (const key of Object.keys(golden).filter((k) => !NOT_SELECTIONS.has(k))) {
    test(`selection ${key} matches the golden`, () => {
      const want = golden[key];
      const years = yearsOf(key);
      const s = summarize(data, core, geo, years);
      assert.equal(s.home?.code ?? null, want.home);
      assert.equal(s.stats.points, want.stats.points);
      assert.equal(s.stats.days, want.stats.days);
      assert.equal(s.stats.places, want.stats.places);
      // capture.mjs rounded the area to 1e-6
      assert.ok(Math.abs(s.stats.areaKm2 - want.stats.areaKm2) <= 1e-6, `areaKm2 ${s.stats.areaKm2} vs ${want.stats.areaKm2}`);
      assert.deepEqual(
        s.countries.map((c) => c.code),
        want.countries,
      );
      assert.deepEqual(s.territories, want.territories);
      assert.deepEqual(
        s.cities.map((c) => c.name),
        want.cities,
      );
      assert.deepEqual(
        s.placePins.map((p) => [p.name, p.cc, p.lat, p.lng]),
        want.placePins,
      );
      // Golden trips cover the first three pins (cities first, then places), keyed by name.
      for (const [name, lines] of Object.entries(want.pinTrips)) {
        const city = s.cities.find((c) => c.name === name);
        const place = s.placePins.find((p) => p.name === name);
        const pin = city ? { city: city.id } : { lat: place.lat, lng: place.lng };
        assert.deepEqual(tripText(pinTrips(data, core, geo, pin, years, 'Europe/Warsaw')), lines, name);
      }
    });
  }

  for (const [tz, days] of Object.entries(golden.days || {})) {
    test(`day list in ${tz} matches the golden`, () => {
      const got = dayList(data, core, null, tz);
      assert.deepEqual(
        got.map((d) => d.day),
        days.map((d) => d[0]),
      );
      // capture.mjs rounded km to 1e-6
      for (let k = 0; k < days.length; k++) assert.ok(Math.abs(got[k].km - days[k][1]) <= 1e-6, `km on ${days[k][0]}`);
      const d = dayDetail(data, core, days[0][0], tz, null);
      assert.equal(d.track.km, got[0].km);
      assert.equal(d.track.t.length, d.track.lat.length);
      assert.equal(dayDetail(data, core, 0, tz, null), null);
    });
  }

  test('days abroad and countries by year match the golden', () => {
    const s = summarize(data, core, geo, null);
    assert.deepEqual(s.abroadByYear, golden.abroadByYear);
    assert.deepEqual(
      Object.fromEntries(Object.entries(s.countriesByYear).map(([y, cs]) => [y, cs.map((c) => c.code)])),
      golden.countriesByYear,
    );
  });
}
