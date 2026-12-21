// Loads the browser geography files (countries.js, tcc.js, cities.js, towns.js, airports.js) in Node:
// each assigns `window.X = …`, so they run in a vm context whose `window` collects the globals.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const FILES = ['countries.js', 'tcc.js', 'cities.js', 'towns.js', 'airports.js'];
const loaded = new Map();

export function loadGeo(root = ROOT) {
  if (!loaded.has(root)) {
    const window = {};
    const context = vm.createContext({ window });
    for (const f of FILES) vm.runInContext(readFileSync(path.join(root, f), 'utf8'), context, { filename: f });
    const { COUNTRIES, TCC_TOTAL, TCC_RULES, TCC_DEFAULT, CITIES, TOWNS, AIRPORTS } = window;
    loaded.set(root, { COUNTRIES, TCC_TOTAL, TCC_RULES, TCC_DEFAULT, CITIES, TOWNS, AIRPORTS });
  }
  return loaded.get(root);
}
