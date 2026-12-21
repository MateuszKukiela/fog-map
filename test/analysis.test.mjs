process.env.TZ = 'Europe/Warsaw'; // the golden was captured in this zone; years and days depend on it

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { analyze, fogParts, includeFor, pinTrips, summarize } from '../analysis.mjs';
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

test('fogParts splits at the cutoff; a segment into recent goes there with its history end copied', () => {
  const data = {
    lat: Float64Array.of(52, 52.1, 52.2, 52.3, 52.4),
    lng: Float64Array.of(21, 21.1, 21.2, 21.3, 21.4),
    t: Float64Array.of(1000, 2000, 3000, Number.NaN, 4000),
    kind: new Uint8Array(5),
  };
  const core = { credible: Uint8Array.of(1, 1, 1, 1, 0), segments: Uint32Array.of(0, 1, 1, 2, 2, 4) };
  const read = (buf) => {
    const n = buf.readUInt32LE(0),
      m = buf.readUInt32LE(4);
    const x = Array.from({ length: n }, (_, i) => buf.readFloatLE(8 + i * 4));
    return { x, segs: Array.from({ length: m * 2 }, (_, i) => buf.readUInt32LE(8 + n * 8 + i * 4)) };
  };
  const { history, recent } = fogParts(data, core, null, 2500);
  const h = read(history),
    r = read(recent);
  const mx = (lng) => Math.fround((lng + 180) / 360);
  assert.deepEqual(h.x, [mx(21.3), mx(21), mx(21.1)], 'the untimed point, then the rest before the cutoff, by time');
  assert.deepEqual(h.segs, [1, 2]);
  assert.deepEqual(r.x, [mx(21.2), mx(21.1)], 'the recent point, then the copied end');
  assert.deepEqual(r.segs, [1, 0], 'the crossing segment; the one to a non-credible point is dropped');

  // The same points merged in another order (a source saved again moves to the end): same history bytes.
  const order = [4, 2, 3, 1, 0];
  const pick = (arr) => arr.constructor.from(order, (i) => arr[i]);
  const shuffled = { lat: pick(data.lat), lng: pick(data.lng), t: pick(data.t), kind: pick(data.kind) };
  const pos = (i) => order.indexOf(i);
  const core2 = { credible: pick(core.credible), segments: Uint32Array.from(core.segments, pos) };
  assert.ok(fogParts(shuffled, core2, null, 2500).history.equals(history));
});
