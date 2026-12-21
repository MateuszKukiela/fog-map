# Server-Side Processing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move all point classification and counting from the browser (`app.js`) to the server. The
server computes results once per data change, in a worker thread. The browser fetches small JSON
plus a compact fog binary and no longer downloads geography files or raw points.

**Architecture:** `analysis.mjs` contains today's classification and counting code, moved from
`app.js` as pure functions. A worker (`analysis-worker.mjs`) merges all sources and runs it. An
`Analyzer` in the server debounces data-change triggers and keeps the latest snapshot in memory.
New `/api/*` endpoints answer from the snapshot, and `app.js` becomes UI that calls them.

**Tech Stack:** Node ≥ 20 (image: `node:22-alpine`), `node:worker_threads`, `node:vm`, `node:test`;
MapLibre in the browser. No npm dependencies, no build step.

**Spec:** `docs/superpowers/specs/2026-12-21-server-side-processing-design.md`

## Global Constraints

- No npm dependencies, no build step. `npm test` and `uvx pre-commit run --all-files` (Biome, etc.) pass after every task.
- Numbers must not drift: countries, territories, cities, days abroad, countries by year, explored area, places, days, points and pins must equal today's output on the same data.
- Every endpoint stays behind the existing login (`authorized()` in `server.mjs`). Analysis responses: `cache-control: no-cache`, `ETag: "<snapshot version>-<query>"`, gzipped through `sendGzip`.
- Years param: `years=2024,2025`; empty or missing = all years. Panel years and days use the process zone (`TZ`); the day view uses the `tz=` the page sends.
- Debounce: ~2 s after uploads, deletes, places and Immich changes; ~30 s after OwnTracks pings; at most ~2 min after the first pending trigger; a trigger during a run queues exactly one more run.
- Snapshot version: server start time plus a counter, unique across restarts.
- Fog binary, little-endian: `u32 nPoints | u32 nSegs | f32 x × n | f32 y × n | u32 segIndex × 2·nSegs`, x/y in Web Mercator 0..1.
- Upload body cap: 512 MB. Immich refresh timer: every `IMMICH_REFRESH_HOURS` (default 6).
- Merging: exactly one source is used as-is; two or more go through `parser.merge()`.
- The open-from-disk mode is removed. Fog Map runs only through `server.mjs`.
- New server files must be added to the `COPY` line in `Dockerfile` and to the `.dockerignore` allowlist, and the geography files keep being copied (the server now reads them).

## Review Focus

1. **Empty library** (no files, no places, no Immich): `/api/summary` returns zero stats and empty lists, `/api/fog` returns `nPoints = 0`, and the page shows the empty upload panel. Nothing returns 500. Test in Task 5.
2. **Points without a time** (photos or places with no date): they still clear fog and count toward countries, as today, but they never appear in days, years or the day view. Test in Task 3.
3. **An OwnTracks ping while a recalculation runs** answers within its normal time, and the run that follows includes the point. Test in Task 4.
4. **Bad query params** (`years=abc`, `tz=Mars/Base`, `d=yesterday`, lat out of range) → 400 with a readable `error`. A year with no data gives an empty result, not an error. Test in Task 5.
5. **A day with a daylight-saving change** (Europe/Warsaw 2026-03-29 is 23 h, 2026-10-25 is 25 h): every point of that day lands in that day, and days on both sides stay separate. Test in Task 3.

---

### Task 1: Capture golden outputs from today's code

Freeze what the current browser code computes, so every later task can prove nothing drifted.

**Files:**
- Create: `test/golden/capture.mjs` (dev tool, needs local Chrome)
- Create: `test/golden/fixtures.json` (committed)
- Owner-data golden: `/private/tmp/claude-503/s/038899231953/scratchpad/golden-owner.json` (never committed)

**Interfaces:**
- Produces: the golden JSON shape later tasks compare against, one entry per selection key (`"all"`, single years, one two-year pair such as `"2024,2025"`):
  `{ "<key>": { stats: {areaKm2, places, days, points}, home: "<cc>", countries: ["<cc>", …], territories: ["<name>", …], cities: ["<name>", …], placePins: [[name, cc, lat, lng], …], pinTrips: { "<pin name>": ["Dec 5, 2026 – Dec 7, 2026", …] } }, abroadByYear: {"<year>": n}, countriesByYear: {"<year>": ["<cc>", …]}, days: { "<tz>": [[dayMs, km], …] } }`
  `days` is recorded for `Europe/Warsaw` and for `America/New_York`.

- [ ] **Step 1: Write `test/golden/capture.mjs <dataDir> <out.json>`**
  1. Copy the repo at `HEAD` (`git archive HEAD`) into a temp dir.
  2. Patch the copy's `app.js`: insert `window.__fm = { state, map, applyFilter, countCountries, countTerritories, countCities, placePins, tripLines, daysAbroadByYear };` before the closing `})();`.
  3. Start that copy's `server.mjs` with `DATA_DIR=<dataDir>`, `PORT=8099`, `TZ=<tz>`, and no `BASIC_AUTH`.
  4. Launch headless Chrome with `--use-angle=swiftshader --enable-unsafe-swiftshader --remote-debugging-port`, the same `TZ`, and `--lang=en-US`. Drive it over CDP: a WebSocket to `/json`, then `Runtime.evaluate`. Reuse the approach in `/private/tmp/claude-503/s/038899231953/scratchpad/bin/cdp.mjs`.
  5. Wait until `__fm.state.include` exists.
  6. For each selection: set `state.years`, call `applyFilter()`, and read the counts from the exposed functions with `state.include`. Read pins from `map.getSource('pins').serialize().data`, and pin trips for the first three pins with the same predicates as the pin click handler (`app.js` around line 1097).
  7. Days come from `FogDay.byDay(state.data, state.include)` and `FogDay.track`. Run the capture once with `TZ=Europe/Warsaw` and once with `TZ=America/New_York`, and merge the `days` from both runs.
- [ ] **Step 2: Build a fixture data dir** from `test/fixtures/*.json` (except `photo.json`). Parse each with `parser.js` and store it with `new Library(dir).put(name, blob)`. The blob encoding is today's `encodePoints` from `app.js:786`. Add one `places.json` with a two-day stay, so the places path is covered.
- [ ] **Step 3: Run the capture** on the fixture dir and write `test/golden/fixtures.json`. Expected: non-empty `countries` for `"all"`.
- [ ] **Step 4: Run it on the owner's data.** Copy `/data` fresh from the box (`ssh -p 2052 mateusz@ssh.januszex.net`, `docker exec fog-map tar -C /data -c sources sources.json places.json immich-cache.json`) into the scratchpad. Write `golden-owner.json`, and record the time from page load to panel filled, plus the transfer bytes, as the "before" timing.
- [ ] **Step 5: Commit** `test/golden/capture.mjs`, `test/golden/fixtures.json` and the fixture-dir builder (as part of `capture.mjs`).

### Task 2: Geography loader and `analysis.mjs` core

**Files:**
- Create: `geo.mjs`, `analysis.mjs`
- Test: `test/analysis.test.mjs`

**Interfaces:**
- Consumes: `parser.js` (`buildSegments`, `distanceM`, `merge`), `fog.js` (`stats`), golden fixture from Task 1.
- Produces:
  - `loadGeo(root = repo dir) → { COUNTRIES, TCC_TOTAL, TCC_RULES, TCC_DEFAULT, CITIES, TOWNS, AIRPORTS }`. Evaluates `countries.js`, `tcc.js`, `cities.js`, `towns.js` and `airports.js` with `node:vm` in a context whose `window` collects the globals. Memoized.
  - `analyze(data, geo) → Core`, where `data = { lat, lng, t, kind }` (Float64Array ×3, Uint8Array) and `Core = { segments: Uint32Array, countryIdx: Int16Array, airport: Uint8Array, home: number, credible: Uint8Array, territory: Int16Array, territoryNames: string[], city: Int16Array }`.
  - `includeFor(data, credible, years: Set<number> | null) → Uint8Array`: credible, and the year (`new Date(t).getFullYear()`, process zone) is in `years`. A null or empty set means all.
  - `summarize(data, core, geo, years) → Summary`, with `Summary = { home: {code, name} | null, range: {first, last} | null, stats: {areaKm2, places, days, points}, countries: [{code, name}], territories: string[], territoryTotal, cities: [{id, name, cc, lat, lng}], placePins: [{name, cc, lat, lng}], bounds: [w, s, e, n] | null, abroadByYear: {year: n}, countriesByYear: {year: [{code, name}]}, allYears: number[] }`. `abroadByYear` and `countriesByYear` always cover all years.
  - `pinTrips(data, core, geo, pin: {city: id} | {lat, lng}, years, tz) → { trips: [[fromDay, toDay]], more: n }`. Days are `'YYYY-MM-DD'` strings in `tz`, newest first, at most 6; `more` counts the older ones.

- [ ] **Step 1: Write failing tests** in `test/analysis.test.mjs`. Load the fixture dir from Task 1, merge as in the Global Constraints, run `analyze` + `summarize`, and assert against `test/golden/fixtures.json` for every selection key:
  - `assert.deepEqual(summary.countries.map(c => c.code), golden[key].countries)`, the same for territories (names), cities (names), placePins and `home`
  - `assert.equal(summary.stats.points, golden[key].stats.points)`, the same for `days` and `places`; `areaKm2` within `1e-9`
  - `abroadByYear` and `countriesByYear` equal the golden
  - `pinTrips`, formatted with `toLocaleDateString('en-US', {year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC'})` and joined with ` – `, equals `golden.pinTrips`
- [ ] **Step 2: Run** `node --test test/analysis.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `geo.mjs` and `analysis.mjs`.** Move the code from `app.js` unchanged in behavior: lines ~177–268 (countries), 291–448 (home, airports, credibility, abroad), 452–470 (countries by year), 473–577 (territories, cities), 945–1032 (place pins, `isStop`, `nearestTown`), 1117–1143 (`tripLines`, returning ranges instead of formatted text). Replace `state.*` reads with parameters: `credibility` gets `home`, and the counters get `(data, core, include)`. Leave `app.js` untouched in this task.
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `geo.mjs analysis.mjs test/analysis.test.mjs`.

### Task 3: Days in any time zone (`day.js`) and day queries

**Files:**
- Modify: `day.js` (`dayStart`, `byDay`)
- Modify: `analysis.mjs` (add day queries)
- Test: `test/day.test.js`, `test/analysis.test.mjs`

**Interfaces:**
- Produces:
  - `dayStart(t, tz) → ms`: the first instant of the calendar day containing `t` in IANA zone `tz`. Caches one `Intl.DateTimeFormat` per zone.
  - `byDay(data, include, tz) → Map<dayMs, Uint32Array>` (same shape as today).
  - `analysis.mjs`: `dayList(data, core, years, tz) → [{day, km}]`, sorted ascending; `dayDetail(data, core, d, tz, years) → { track: {t, lat, lng, gap, km, stops}, line: {t, lat, lng, link} } | null` (arrays as plain number arrays for JSON).

- [ ] **Step 1: Write failing tests** in `test/day.test.js`:
  - `dayStart(Date.parse('2026-03-29T12:00:00Z'), 'Europe/Warsaw') === Date.parse('2026-03-28T23:00:00Z')`
  - `dayStart(Date.parse('2026-10-25T23:30:00Z'), 'Europe/Warsaw') === Date.parse('2026-10-25T23:00:00Z')` (the next day)
  - `dayStart(Date.parse('2026-10-25T22:59:00Z'), 'Europe/Warsaw') === Date.parse('2026-10-24T22:00:00Z')` (inside the 25 h day)
  - `dayStart(Date.parse('2026-07-01T03:00:00Z'), 'America/New_York') === Date.parse('2026-06-30T04:00:00Z')`
  - `byDay` over points every 30 min across 2026-03-28 … 2026-03-30 in Warsaw gives exactly 3 keys, and the middle day holds 46 points (23 h).
  - Review Focus 2: in `byDay`, points with `t = NaN` are in no day.
  - In `test/analysis.test.mjs`: `dayList(…, null, tz)` equals `golden.days[tz]` (day, km within `1e-9`) for both recorded zones.
- [ ] **Step 2: Run** `node --test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - `dayStart`: read the local `y-m-d` in `tz` from `formatToParts`, take `guess = Date.UTC(y, m-1, d)`, subtract the zone offset at `guess`, then recheck the offset at the result once (DST at midnight).
  - `byDay`: never call `dayStart` per point. Sort the timed indices, then walk them, moving the current day forward with `next = dayStart(cur + 36 h, tz)` (36 h always lands inside the following day).
  - The app's existing `day.test.js` callers pass `tz`.
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit** `day.js analysis.mjs test/day.test.js test/analysis.test.mjs`.

### Task 4: Worker, snapshot and `Analyzer`

**Files:**
- Create: `analysis-worker.mjs`, `analyzer.mjs`
- Modify: `library.mjs` (add `encodePoints`/`decodePoints`, moved from `app.js:786-803`)
- Test: `test/analyzer.test.mjs`

**Interfaces:**
- Consumes: `analyze` (Task 2), `parser.parse`/`merge`.
- Produces:
  - `Inputs = { files: [{ id, name, blob: Buffer (raw, un-gzipped) }], places: Place[], immichJson: string | null }`.
  - `computeInWorker(inputs) → Promise<Snapshot>`. Runs `analysis-worker.mjs`, which decodes the blobs, parses `{source: 'manual', places}` and the Immich JSON, merges by the Global Constraints rule, runs `analyze`, and transfers the typed arrays back.
  - `Snapshot = { version: string, data, core, parts: [{ name, kind: 'file' | 'places' | 'immich', id?, points }] }`.
  - `class Analyzer { constructor({ load: () => Promise<Inputs>, compute = computeInWorker, timers = globalThis }) ; trigger(kind: 'edit' | 'ping') ; current(): Promise<Snapshot> ; latest: Snapshot | null }`.
    - `version` = `${startTime.toString(36)}-${counter}`.
    - `current()` waits only when no snapshot exists yet.
    - Delays: `edit` 2000 ms, `ping` 30000 ms, at most 120000 ms after the first pending trigger. A trigger during a run queues exactly one more run.
  - `library.mjs`: `encodePoints({lat, lng, t, kind}) → Buffer`, `decodePoints(Buffer) → {lat, lng, t, kind}`.

- [ ] **Step 1: Write failing tests** (`test/analyzer.test.mjs`), using fake timers (`node:test` `mock.timers`) and a stub `compute` that resolves on demand:
  - one `edit` trigger → compute starts after 2000 ms, not at 1999
  - `ping` every 10 s for 5 min → compute starts by 120000 ms after the first ping
  - two triggers during a running compute → exactly one more run after it finishes
  - `current()` before any snapshot waits for the first one; after that it returns `latest` at once while a run is in flight
  - each snapshot's `version` differs from the previous one and starts with the start-time prefix
  - integration (real worker, fixture dir from Task 1): the snapshot's `core.credible` count and `parts` names match a direct `analyze` call
  - Review Focus 3: while a stub compute blocks for 2 s, `library.append` (`OwnTracks`) resolves in under 200 ms
- [ ] **Step 2: Run** `node --test test/analyzer.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** `analysis-worker.mjs`, `analyzer.mjs` and the `library.mjs` codec.
- [ ] **Step 4: Run** `node --test`. Expected: all pass.
- [ ] **Step 5: Commit.**

### Task 5: Fog binary, towns, and the server API

**Files:**
- Modify: `analysis.mjs` (`fogBuffer`, `searchTowns`, `nearestTown` export), `server.mjs`, `Dockerfile`, `.dockerignore`, `README.md`
- Test: `test/server.test.js`, `test/analysis.test.mjs`

**Interfaces:**
- Consumes: Tasks 2–4.
- Produces (HTTP; the browser tasks depend on these exact shapes):
  - `GET /api/summary?years=` → `{ version, immichError: string | null, parts, ...Summary }`
  - `GET /api/fog?years=` → the fog binary, plus header `x-snapshot-version`
  - `GET /api/days?years=&tz=` → `[{day, km}]`
  - `GET /api/day?d=&tz=&years=` → `dayDetail` result, or 404 `{error}` when the day has no points
  - `GET /api/pin-trips?city=<id>|lat=&lng=&years=&tz=` → `{trips, more}`
  - `GET /api/towns?q=` → `[[name, cc, lat, lng, pop, capital]]`, at most 8, ranked as `searchPlaces` (`app.js:1749-1769`)
  - `GET /api/towns/near?lat=&lng=` → `[name, cc, lat, lng, …] | null` within 30 km
  - `POST /api/sources` with `content-type: application/json` (raw export, name in `x-source-name`, cap 512 MB):
    - parses with `parser.parse`, stores with `library.put`, returns `{source}`, triggers `edit`
    - `format === 'manual'` → adds new places (skip exact duplicates, as `importPlaces`), returns `{places, added}`
    - no points → 400 with today's "No location points found…" text
  - `POST /api/immich/sync` → waits for a sync and returns `{photos: n}`, or 502 `{error}`
- `analysis.mjs`: `fogBuffer(data, core, years) → Buffer` (format in the Global Constraints, segments limited to included pairs as `prepare()` does), `searchTowns(geo, q)`, `nearestTown(geo, lat, lng, maxM)`.

- [ ] **Step 1: Write failing tests.**
  - `test/analysis.test.mjs`: decoding `fogBuffer(…, null)` gives `nPoints` equal to the included point count. Each segment's index pair maps to the same Mercator coordinates `fog.prepare()` produces (within f32 precision, `5e-8`).
  - `test/server.test.js`: upload `test/fixtures/android-timeline.json` raw, then poll `/api/summary` until `version` changes. Then assert:
    - `countries` is non-empty
    - `/api/fog` has `content-encoding: gzip` and a matching `x-snapshot-version`
    - a repeat request with `if-none-match` → 304
    - `/api/days?tz=Europe/Warsaw` is a non-empty array
    - `/api/towns?q=warsz` returns `Warszawa` first
    - `/api/towns/near?lat=52.23&lng=21.01` → `Warszawa`
    - `/countries.js`, `/towns.js`, `/cities.js`, `/airports.js`, `/tcc.js` → 404
    - the old binary upload (`application/octet-stream`) → 415
  - Review Focus 1: on a fresh data dir, `/api/summary` → 200 with `stats.points === 0` and `countries` empty, and `/api/fog` → 8-byte body with `nPoints 0`.
  - Review Focus 4: `years=abc`, `tz=Mars/Base`, `d=yesterday`, `lat=95` → 400 with an `error` string; `years=1999` → 200 with empty lists.
  - Immich: with the test's fake Immich, `POST /api/immich/sync` → `{photos: 2}`, and the next snapshot's `parts` contains `Immich (live)`. Make the fake fail → `/api/summary` `immichError` is set.
- [ ] **Step 2: Run** `node --test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement in `server.mjs`.**
  - An `Analyzer` whose `load()` reads every library blob (gunzip), `library.places` and the Immich cache body.
  - Trigger `edit` on source put/delete, places PUT, Immich sync done, settings save or disconnect. Trigger `ping` on OwnTracks append.
  - Immich refresh: `setInterval(syncImmich, REFRESH_MS)` while connected, plus a startup sync when the cache is missing or stale. Keep the last error for `immichError`; page requests no longer start syncs.
  - Validate params:
    - `years`: `/^\d{4}(,\d{4})*$/`
    - `tz`: `new Intl.DateTimeFormat('en', {timeZone})` must not throw
    - `d`: integer
    - `lat`/`lng`: in range
  - ETag `"${version}-${url.search}"`; answer `if-none-match` with 304.
  - Remove the geography files from `STATIC` (`parser.js` stays: `day.js` needs it in the browser). Remove `GET /api/sources/<id>` and the octet-stream upload; keep DELETE.
  - Add `geo.mjs analysis.mjs analysis-worker.mjs analyzer.mjs` to the `Dockerfile` `COPY` line and the `.dockerignore` allowlist.
  - README: drop the "works opened straight from disk" paragraph and the `immich-export.mjs` local-mode note, update the file table, and add `TZ` to the configuration table ("Time zone for days and years in the panel, e.g. `Europe/Warsaw`").
  - Update existing server tests that used the blob GET or the binary upload.
- [ ] **Step 4: Run** `node --test` and `uvx pre-commit run --all-files`. Expected: all pass.
- [ ] **Step 5: Verify the image honors `TZ`:**
  `docker build -t fog-map:test . && docker run --rm -e TZ=Europe/Warsaw fog-map:test node -e "console.log(new Date(Date.UTC(2026,6,1)).getTimezoneOffset())"`
  Expected: `-120`. If it prints `0`, add `tzdata` to the `apk add` line and rerun.
- [ ] **Step 6: Commit.**

### Task 6: Browser: loading, panel, fog, years, files, uploads, settings

**Files:**
- Modify: `app.js`, `index.html`
- Test: manual check in Task 8 (no browser test harness in the repo)

**Interfaces:**
- Consumes: the HTTP shapes in Task 5.
- Produces: in `app.js`, `state = { summary, prep, years: Set, version }`, plus `loadAll()` and `refreshAfterChange()` (poll `/api/summary` every 1 s until `version` changes, at most 60 s, then `loadAll()`), used by Task 7.

- [ ] **Step 1: `index.html`.**
  - Script tags: only MapLibre, `parser.js` (`day.js` loads it at startup), `fog.js`, `day.js`, then `app.js`.
  - Remove the geography script tags and the `local-only` note.
- [ ] **Step 2: `app.js` loading.**
  - Fetch `/api/summary?years=` and `/api/fog?years=` in parallel, without waiting for the map (only `fog.setData` and `setPins` wait for `mapReady`).
  - If the summary's `version` and the fog's `x-snapshot-version` differ, refetch the older one.
  - Build `prep = { x, y, seg, levels: new Map() }` from the binary: x/y as `Float32Array` views, `seg` expanded from index pairs into a `Float32Array(4·nSegs)`.
- [ ] **Step 3: Rendering from the summary.**
  - `renderStats`, `renderYears`, `renderAbroad`, `renderCountriesByYear`, fit-to-data (from `bounds`), the files list (from `parts`), and the Immich error line.
  - The look and text stay the same; `flag(code)` stays in the browser.
- [ ] **Step 4: Year chips** refetch summary + fog with `years=`.
- [ ] **Step 5: Uploads, deletes, places and settings.**
  - Uploads send the raw `File` body (`content-type: application/json`) to `POST /api/sources`, then call `refreshAfterChange()`.
  - Delete source and places save call `refreshAfterChange()`.
  - Settings Save and Sync now call `POST /api/immich/sync` and show `photos` or the error exactly as today's messages do; Disconnect calls `refreshAfterChange()`.
- [ ] **Step 6: Delete the dead code.** Remove IndexedDB (`db`, `save`, `readLocal`, `forgetLocal`, `restore`, `moveLocalToServer`, `splitBySource`, `placesFromPoints`), `readFiles`' local branch, `encodePoints`/`decodePoints`, and every classification function moved in Task 2.
- [ ] **Step 7: Run** `node --test` and `uvx pre-commit run --all-files`. Expected: pass. `grep -nE "COUNTRIES|TOWNS|CITIES|AIRPORTS|TCC_|indexedDB" app.js` → no output.
- [ ] **Step 8: Commit.**

### Task 7: Browser: day view, pin popups, places search

**Files:**
- Modify: `app.js`

**Interfaces:**
- Consumes: Task 6 `state`/`loadAll`, and `/api/days`, `/api/day`, `/api/pin-trips`, `/api/towns`, `/api/towns/near` from Task 5.
- Produces: none for later tasks.

- [ ] **Step 1: Day view.**
  - `tz = Intl.DateTimeFormat().resolvedOptions().timeZone`.
  - `day.keys`/`day.km` come from `/api/days?years=&tz=`, cached per `version` + years.
  - `showDay(d)` fetches `/api/day?d=&tz=&years=` (cached per day until `version` changes), then draws `track` and `line` as today. The playing dot uses `FogDay.positionAt(line, t)`.
  - Calendar shading uses `km` from the day list instead of computing tracks.
- [ ] **Step 2: Pin popups** fetch `/api/pin-trips` with `city=<id>` for city pins, or the pin's `lat`/`lng` for place pins, plus `years` and `tz`. Format with today's `fmtDay` range text and `+ N earlier trips`.
- [ ] **Step 3: Places search and pick-on-map.**
  - The search box calls `/api/towns?q=`, debounced 150 ms.
  - Picking on the map calls `/api/towns/near` to prefill the name, as `app.js` ~1848 does today.
- [ ] **Step 4: Run** `node --test` and lint. Expected: pass. `grep -n "byDay\|track(\|nearestTown\|searchIndex" app.js` → no output.
- [ ] **Step 5: Commit.**

### Task 8: Verify on the owner's data, then release

**Files:**
- Modify: `CHANGELOG.md`, `package.json` (2.0.0: the open-from-disk mode is removed)

- [ ] **Step 1: Run the new server** on the Task 1 copy of the owner's data with `TZ=Europe/Warsaw`, and compare every field with `golden-owner.json`. Use `/api/summary` per selection, `/api/pin-trips` for the recorded pins, and `/api/days` for both zones. Expected: identical (`areaKm2` within `1e-9`).
- [ ] **Step 2: Load the page in headless Chrome** (the same CDP approach as Task 1) and record the time to panel filled and the transfer bytes. Expected: faster than the "before" timing from Task 1. The panel text matches the golden, the year chips work, and a day view opens.
- [ ] **Step 3: Write the changelog entry** (2.0.0, with "Removed: opening `index.html` from disk") and bump `package.json`. Commit, then `git tag -a v2.0.0 -m v2.0.0`.
- [ ] **Step 4: Ask the owner before pushing and deploying.** On their yes: push `main` and the tag, then run `gh run watch <tag run id> --exit-status` and `ssh -p 2052 mateusz@ssh.januszex.net 'cd ~/mariusz-box && docker compose pull -q fog-map && docker compose up -d fog-map'`. Expected: `docker inspect -f '{{.State.Health.Status}}' fog-map` → `healthy`, and `/api/summary` answers 200 inside the container.
