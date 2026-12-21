process.env.TZ = 'Europe/Warsaw'; // the golden was captured in this zone; years and days depend on it

// The owner's real data (never committed): OWNER_DATA_DIR=<data dir> OWNER_GOLDEN=<golden.json> node --test test/analysis-owner.test.mjs
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { testAgainstGolden } from './golden/compare.mjs';

const { OWNER_DATA_DIR, OWNER_GOLDEN } = process.env;
if (OWNER_DATA_DIR && OWNER_GOLDEN) testAgainstGolden(JSON.parse(readFileSync(OWNER_GOLDEN, 'utf8')), async () => OWNER_DATA_DIR);
else test('owner data matches its golden', { skip: 'set OWNER_DATA_DIR and OWNER_GOLDEN' }, () => {});
