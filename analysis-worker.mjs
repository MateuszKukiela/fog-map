// Runs one analysis off the main thread: merge every source, classify every point, send the arrays back.
import { parentPort } from 'node:worker_threads';
import { analyze, mergeInputs, summarize } from './analysis.mjs';
import { loadGeo } from './geo.mjs';

parentPort.once('message', (inputs) => {
  try {
    const { data, parts } = mergeInputs(inputs);
    const geo = loadGeo();
    const core = analyze(data, geo);
    const summaryAll = summarize(data, core, geo, null); // the page's first request; too slow for the main thread
    const arrays = [...Object.values(data), ...Object.values(core)].filter((v) => ArrayBuffer.isView(v));
    parentPort.postMessage({ data, core, parts, summaryAll }, [...new Set(arrays.map((a) => a.buffer))]);
  } catch (err) {
    parentPort.postMessage({ error: err.stack || String(err) });
  }
});
