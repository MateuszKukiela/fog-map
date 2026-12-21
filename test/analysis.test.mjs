process.env.TZ = 'Europe/Warsaw'; // the golden was captured in this zone; years and days depend on it

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { analyze, includeFor, pinTrips, summarize } from '../analysis.mjs';
import { loadGeo } from '../geo.mjs';
import { testAgainstGolden } from './golden/compare.mjs';
import { buildFixtureDir } from './golden/fixture-data.mjs';

testAgainstGolden(JSON.parse(readFileSync(new URL('./golden/fixtures.json', import.meta.url), 'utf8')), buildFixtureDir);

test('loadGeo reads the geography files once', () => {
  const geo = loadGeo();
  assert.equal(loadGeo(), geo);
  assert.ok(geo.COUNTRIES.length > 200 && geo.CITIES.length && geo.TOWNS.length && geo.AIRPORTS.length);
  assert.equal(typeof geo.TCC_TOTAL, 'number');
});

test('includeFor keeps credible points of the selected years; empty or null means all', () => {
  const data = { t: Float64Array.from([Date.UTC(2024, 5, 1), Date.UTC(2025, 5, 1), Number.NaN, Date.UTC(2025, 6, 1)]) };
  const credible = Uint8Array.from([1, 1, 1, 0]);
  assert.deepEqual([...includeFor(data, credible, null)], [1, 1, 1, 0]);
  assert.deepEqual([...includeFor(data, credible, new Set())], [1, 1, 1, 0]);
  assert.deepEqual([...includeFor(data, credible, new Set([2025]))], [0, 1, 0, 0]);
});

test('an empty data set summarizes to zeros', () => {
  const geo = loadGeo();
  const data = { lat: new Float64Array(), lng: new Float64Array(), t: new Float64Array(), kind: new Uint8Array() };
  const core = analyze(data, geo);
  const s = summarize(data, core, geo, null);
  assert.equal(s.home, null);
  assert.equal(s.range, null);
  assert.equal(s.bounds, null);
  assert.equal(s.stats.points, 0);
  assert.deepEqual([s.countries, s.cities, s.placePins, s.allYears], [[], [], [], []]);
  assert.deepEqual(pinTrips(data, core, geo, { city: 0 }, null, 'UTC'), { trips: [], more: 0 });
});
