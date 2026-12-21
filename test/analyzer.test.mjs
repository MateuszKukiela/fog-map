process.env.TZ = 'Europe/Warsaw';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze, mergeInputs } from '../analysis.mjs';
import { Analyzer, computeInWorker } from '../analyzer.mjs';
import { loadGeo } from '../geo.mjs';
import { inputsOf } from './golden/compare.mjs';
import { buildFixtureDir } from './golden/fixture-data.mjs';

// A compute stub that finishes only when told to.
function stub() {
  const runs = [];
  const compute = () =>
    new Promise((resolve) => {
      runs.push(() => resolve({ data: {}, core: {}, parts: [] }));
    });
  return { runs, compute };
}
const tick = () => new Promise((r) => setImmediate(r));

test('an edit runs after 2 s, a ping stream at most 2 min after it started', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { runs, compute } = stub();
  const a = new Analyzer({ load: async () => ({}), compute });
  a.trigger('edit');
  t.mock.timers.tick(1999);
  await tick();
  assert.equal(runs.length, 0);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(runs.length, 1);
  runs[0]();
  await tick();

  for (let s = 0; s < 300; s += 10) {
    a.trigger('ping');
    t.mock.timers.tick(10000);
    await tick();
    if (runs.length > 1) {
      assert.ok(s + 10 <= 120, `ran after ${s + 10} s`);
      return;
    }
  }
  assert.fail('a steady ping stream never ran');
});

test('triggers during a run queue exactly one more run', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { runs, compute } = stub();
  const a = new Analyzer({ load: async () => ({}), compute });
  a.trigger('edit');
  t.mock.timers.tick(2000);
  await tick();
  a.trigger('edit');
  t.mock.timers.tick(2000);
  a.trigger('edit');
  t.mock.timers.tick(2000);
  await tick();
  assert.equal(runs.length, 1);
  runs[0]();
  await tick();
  await tick();
  assert.equal(runs.length, 2);
  runs[1]();
  await tick();
  assert.equal(runs.length, 2);
});

test('pending until a run that started after the last edit finishes; pings never pend', async () => {
  const { runs, compute } = stub();
  const a = new Analyzer({ load: async () => ({}), compute });
  a.run();
  await tick();
  runs[0]();
  await tick();
  assert.equal(a.pending, false);
  a.trigger('ping');
  assert.equal(a.pending, false);
  a.run(); // a run already under way when the edit arrives doesn't cover it
  await tick();
  a.trigger('edit');
  runs[1]();
  await tick();
  assert.equal(a.pending, true);
  a.run();
  await tick();
  runs[2]();
  await tick();
  assert.equal(a.pending, false);
  clearTimeout(a.timer);
});

test('current() waits only for the first snapshot; versions are unique', async () => {
  const { runs, compute } = stub();
  const a = new Analyzer({ load: async () => ({}), compute });
  const first = a.current();
  await tick();
  runs[0]();
  const s1 = await first;
  assert.match(s1.version, /^[0-9a-z]+-1$/);
  a.run();
  await tick();
  assert.equal(await a.current(), s1, 'answers with the old snapshot while a run is in flight');
  runs[1]();
  await tick();
  assert.notEqual(a.latest.version, s1.version);
  assert.equal(a.latest.version.split('-')[0], s1.version.split('-')[0]);
});

test('the worker computes what a direct analyze() does', async () => {
  const inputs = await inputsOf(await buildFixtureDir());
  const got = await computeInWorker(inputs);
  const { data, parts } = mergeInputs(inputs);
  const core = analyze(data, loadGeo());
  assert.deepEqual(got.parts, parts);
  assert.deepEqual([...got.core.credible], [...core.credible]);
  assert.equal(got.core.home, core.home);
  assert.deepEqual(got.core.territoryNames, core.territoryNames);
});

test('a library append is not held up by a running analysis', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Library } = await import('../library.mjs');
  const lib = new Library(await mkdtemp(join(tmpdir(), 'fog-')));
  await lib.load();
  const { runs, compute } = stub();
  const a = new Analyzer({ load: async () => ({}), compute });
  a.run();
  const start = Date.now();
  await lib.append('OwnTracks', [[52.2, 21.0, Date.now()]]);
  a.trigger('ping');
  assert.ok(Date.now() - start < 200);
  runs[0]();
});
