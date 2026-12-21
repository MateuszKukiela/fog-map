const test = require('node:test');
const assert = require('node:assert/strict');
const { byDay, track, smooth, positionAt } = require('../day.js');

const at = (h, m = 0, d = 12) => new Date(2026, 9, d, h, m).getTime();
// Home 08:00-08:30, walk ~1.1 km east in 15 min, café 08:45-09:15, then late evening the day before.
const rows = [
  [52.23, 21.0, at(8)],
  [52.2301, 21.0001, at(8, 15)],
  [52.23, 21.0, at(8, 30)],
  [52.23, 21.008, at(8, 37)],
  [52.23, 21.016, at(8, 45)],
  [52.2301, 21.016, at(9)],
  [52.23, 21.016, at(9, 15)],
  [52.25, 21.016, at(11)], // 2 km north, nearly 2 h later: no data in between
  [50, 19, at(23, 0, 11)],
];
const data = {
  lat: Float64Array.from(rows, (r) => r[0]),
  lng: Float64Array.from(rows, (r) => r[1]),
  t: Float64Array.from(rows, (r) => r[2]),
  kind: new Uint8Array(rows.length),
};

test('byDay groups by local day, sorted, honoring include', () => {
  const days = byDay(data, null);
  assert.deepEqual([...days.keys()].sort(), [at(0, 0, 11), at(0)]);
  assert.deepEqual([...days.get(at(0))], [0, 1, 2, 3, 4, 5, 6, 7]);
  const include = new Uint8Array(rows.length).fill(1);
  include[8] = 0;
  assert.deepEqual([...byDay(data, include).keys()], [at(0)]);
});

test('track finds stops, distance and positions along the route', () => {
  const tr = track(data, byDay(data, null).get(at(0)));
  assert.equal(tr.stops.length, 2);
  assert.equal(tr.stops[0].from, at(8));
  assert.equal(tr.stops[0].to, at(8, 30));
  assert.equal(tr.stops[1].from, at(8, 45));
  assert.ok(tr.km > 1 && tr.km < 1.3, String(tr.km));
  assert.deepEqual(positionAt(tr, at(7)), [52.23, 21.0]); // before the first point: hold it
  const [lat, lng] = positionAt(tr, at(8, 41));
  assert.equal(lat, 52.23);
  assert.ok(lng > 21.008 && lng < 21.016);
  assert.deepEqual(positionAt(tr, at(10)), [52.23, 21.016]); // in the gap: hold the last fix
  assert.deepEqual(positionAt(tr, at(22)), [52.25, 21.016]);
  assert.deepEqual([...tr.gap], [0, 0, 0, 0, 0, 0, 1, 0]); // only the 2 km jump, not standing still
});

test('smooth rounds runs, keeps their ends, gaps and time order', () => {
  const tr = track(data, byDay(data, null).get(at(0)));
  const sm = smooth(tr);
  assert.ok(sm.t.length > tr.t.length);
  for (let k = 1; k < sm.t.length; k++) assert.ok(sm.t[k] >= sm.t[k - 1]);
  assert.equal(sm.t[0], tr.t[0]);
  assert.equal(sm.lat[sm.t.length - 1], 52.25); // the point after the gap stays put
  assert.equal(sm.link.filter((l) => !l).length, tr.link.filter((l) => !l).length); // same breaks
  const [lat, lng] = positionAt(sm, at(8, 41));
  assert.ok(Math.abs(lat - 52.23) < 1e-4 && lng > 21.008 && lng < 21.016);
});

test('dayStart in a given zone handles 23 h and 25 h days', () => {
  const { dayStart } = require('../day.js');
  const W = 'Europe/Warsaw';
  assert.equal(dayStart(Date.parse('2026-03-29T12:00:00Z'), W), Date.parse('2026-03-28T23:00:00Z'));
  assert.equal(dayStart(Date.parse('2026-10-25T23:30:00Z'), W), Date.parse('2026-10-25T23:00:00Z'));
  assert.equal(dayStart(Date.parse('2026-10-25T22:59:00Z'), W), Date.parse('2026-10-24T22:00:00Z'));
  assert.equal(dayStart(Date.parse('2026-07-01T03:00:00Z'), 'America/New_York'), Date.parse('2026-06-30T04:00:00Z'));
  // Santiago skips midnight on 2026-09-06: the day starts at 01:00 local.
  assert.equal(dayStart(Date.parse('2026-09-06T15:00:00Z'), 'America/Santiago'), Date.parse('2026-09-06T04:00:00Z'));
});

test('byDay in a zone splits on local midnight across a DST change and skips untimed points', () => {
  const start = Date.parse('2026-03-27T23:00:00Z'); // 2026-03-28 00:00 Warsaw
  const t = [];
  for (let x = start; x < Date.parse('2026-03-30T22:00:00Z'); x += 30 * 60000) t.push(x);
  t.push(Number.NaN);
  const d = { lat: new Float64Array(t.length), lng: new Float64Array(t.length), t: Float64Array.from(t), kind: new Uint8Array(t.length) };
  const days = byDay(d, null, 'Europe/Warsaw');
  assert.deepEqual([...days.keys()], [start, Date.parse('2026-03-28T23:00:00Z'), Date.parse('2026-03-29T22:00:00Z')]);
  assert.equal(days.get(Date.parse('2026-03-28T23:00:00Z')).length, 46); // the 23 h day
  assert.ok(![...days.values()].some((idx) => idx.includes(t.length - 1)));
});
