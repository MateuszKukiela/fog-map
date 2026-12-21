import assert from 'node:assert/strict';
import test from 'node:test';
import { decodePoints, encodePoints, validatePoints } from '../library.mjs';

test('encodePoints and decodePoints round-trip, including NaN times', () => {
  const d = { lat: [50.06, -33.9], lng: [19.94, 151.2], t: [1.7e12, Number.NaN], kind: [0, 4] };
  const buf = encodePoints(d);
  assert.equal(validatePoints(buf), null);
  const back = decodePoints(buf);
  assert.deepEqual(Array.from(back.lat), d.lat);
  assert.deepEqual(Array.from(back.lng), d.lng);
  assert.equal(back.t[0], 1.7e12);
  assert.ok(Number.isNaN(back.t[1]));
  assert.deepEqual(Array.from(back.kind), d.kind);
});
