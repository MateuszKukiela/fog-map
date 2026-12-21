// Builds a throwaway DATA_DIR from test/fixtures (library blobs + one two-day stay), for golden capture and server-side tests.
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePoints, Library } from '../../library.mjs';

const { parse } = createRequire(import.meta.url)('../../parser.js');
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

export async function buildFixtureDir() {
  const dir = await mkdtemp(path.join(tmpdir(), 'fog-fixture-'));
  const lib = new Library(dir);
  for (const name of (await readdir(FIXTURES)).filter((f) => f.endsWith('.json') && f !== 'photo.json').sort()) {
    await lib.put(name, encodePoints(parse(JSON.parse(await readFile(path.join(FIXTURES, name), 'utf8')))));
  }
  await lib.setPlaces([{ name: 'Lisbon', lat: 38.7223, lng: -9.1393, date: '2024-06-01', to: '2024-06-02' }]);
  return dir;
}
