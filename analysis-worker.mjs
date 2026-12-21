// Runs one analysis off the main thread: merge every source, classify every point, send the arrays back.
import { parentPort } from 'node:worker_threads';
import { analyze, mergeInputs } from './analysis.mjs';
import { loadGeo } from './geo.mjs';

parentPort.once('message', (inputs) => {
  try {
    const { data, parts } = mergeInputs(inputs);
    const core = analyze(data, loadGeo());
    const arrays = [...Object.values(data), ...Object.values(core)].filter((v) => ArrayBuffer.isView(v));
    parentPort.postMessage({ data, core, parts }, [...new Set(arrays.map((a) => a.buffer))]);
  } catch (err) {
    parentPort.postMessage({ error: err.stack || String(err) });
  }
});
