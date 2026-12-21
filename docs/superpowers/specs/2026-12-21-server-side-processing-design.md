# Server-side processing

Date: 2026-12-21 · Status: draft for approval (reviewed by a builder check)

## Why

The first load is slow because the browser does all the work. On every visit it downloads every raw
point (~330k, 25 bytes each), the Immich photo list, and 4.8 MB of geography (`countries.js`,
`towns.js`, `cities.js`, `airports.js`). Then it spends ~1 s classifying points before anything
shows. The server is a plain file store. The owner wants the processing done the normal way: the
server works out the results once when the data changes, and the browser shows them.

## Goals

- The browser downloads only what it draws or shows: fog geometry as compact binary, plus small JSON
  for the panel, pins and the day view. No geography files and no raw points in the browser.
- The server classifies the data once per data change, not once per page view, and keeps the
  results in memory.
- The numbers stay the same. Countries, territories, cities, days abroad, countries by year, explored
  area, places, days, points and pins must match today's output on the same data.
- Phone pings never wait on the recalculation, and neither do page loads once results exist.

## Non-goals

- Server-rendered fog tiles. The fog keeps rendering on the GPU from points (`FogLayer` in `fog.js`).
- Any change to the counting rules, their thresholds or the UI's look.
- Multi-user support.

## Anti-goals (a failure even if it works)

- Counts that drift from today's on the same data.
- A page that is slower to show the panel than today on the owner's data.
- OwnTracks pings that time out or get dropped while a recalculation runs.

## Decided by the owner

- **The open-from-disk / browser-only mode is dropped.** Fog Map only runs through `server.mjs`. This
  removes the IndexedDB storage, `moveLocalToServer`, `splitBySource`, `placesFromPoints` and the
  `local-only` UI text, and changes the README's "works opened straight from disk" line.
- **Approach A** (below).
- The fog points can be any compact binary format.

## Approaches considered

- **A. The server keeps results in memory and answers small requests (chosen).** The server merges
  all sources, classifies every point once per data change in a worker thread, and keeps the
  per-point results. Requests such as "summary for these years" are built from them in milliseconds,
  so any combination of years works without precomputing each one.
- **B. Like A, with each year's results precomputed and saved to disk.** Rejected: selecting several
  years needs either a precomputed result per combination, or a merge in the browser that breaks the
  weight thresholds (a country with 2 points in each of two years should count). A already answers
  fast enough.
- **C. The server draws fog tiles.** Rejected for now: the renderer would be rewritten and tiles made
  per year filter. At ~330k points the cleaned set is a few MB, so tiles pay off only at millions of
  points.

## Design

### Server modules

- **`analysis.js`** (new, Node only). Contains the classification code moved out of `app.js`
  unchanged in behavior: `classifyCountries` / `countryAt` / `nearestCountry`, `airportMask`,
  `detectHome`, `credibility`, `classifyTerritories` / `territoryAt`, `classifyCities`, `buildSegments`
  (already in `parser.js`), and the counting and aggregating functions (`countCountries`,
  `countTerritories`, `countCities`, `daysAbroadByYear`, countries by year, `placePins` / `isStop` /
  `nearestTown`, `tripLines`, `stats` from `fog.js`). Inputs are the merged point arrays and the
  geography data. Pure functions, so they can be tested in Node.
- **The geography files move to the server only.** `countries.js`, `tcc.js`, `cities.js`, `towns.js`
  and `airports.js` today assign `window.X = …`. They become loadable in Node (export via
  `module.exports`, or are read and evaluated by the loader; builder's call) and leave the `STATIC`
  list, so the server no longer serves them.
- **The worker** (`worker_threads`) loads all sources from `library` (blobs), the places list and
  the Immich cache, merges them (`parser.merge`), runs the classification and posts the per-point
  arrays back as transferable typed arrays. The main thread keeps one **analysis snapshot**:
  `{ version, data (lat, lng, t, kind), segments, countryIdx, airport, home, credible, territory,
  territoryNames, city }`.
- **Recalculation triggers:** source upload or delete, places saved, Immich sync finished or settings
  changed, OwnTracks point appended. Triggers are debounced: about 2 s after uploads, deletes, places
  or Immich changes, about 30 s after OwnTracks pings, since they arrive in streams. *(My call)* A
  steady stream of pings can't hold the run off forever: it runs at most ~2 min after the first
  pending trigger. A trigger during a run queues exactly one more run. Requests always use the latest finished snapshot. Only the
  very first request after startup, when no snapshot exists yet, waits for one.
- **Snapshot version** *(my call)*: server start time plus a counter, so it stays unique across
  restarts and an ETag never matches an older snapshot.
- **Merging** *(my call)*: keep today's rule. A single source is used as-is, and only two or more go
  through `parser.merge()` (which drops exact duplicates), so point counts don't change.
- **Immich** *(my calls)*: the server refreshes on its own timer every `IMMICH_REFRESH_HOURS`
  (default 6), and at startup when the cache is stale. Page visits no longer start a sync, and the
  page never calls `/api/immich`. With a fresh connection and no cache, the snapshot is built without
  photos and rebuilt when the first sync finishes. The last sync error, if any, is in
  `/api/summary` as `immichError` and shows in the panel as today ("Immich: …"). Settings "Save" and
  "Sync now" call a sync endpoint that waits for the sync and returns the photo count or the error,
  as the dialog shows today.
- **Time zone.** Days and years are cut at local midnight, today in the browser's zone.
  - **Day view: the device's zone, as today (owner's decision).** The page sends its IANA zone
    (`Intl.DateTimeFormat().resolvedOptions().timeZone`) as `tz=` to `/api/days`, `/api/day` and
    `/api/pin-trips`. The server groups points into days in that zone, so `day.js`'s `dayStart`
    (`setHours`, process-local) must be rewritten to work in any given zone, DST days included (23 h
    and 25 h days), with tests. The calendar, hour colours, stop bars and clock times keep using the
    device zone, so they line up with the keys.
  - **Panel counts and the precomputed snapshot: the server's zone.** Credibility, home country, days
    abroad, years and stats use the process zone (`TZ`). Near midnight while abroad, a point can sit
    on a different day in the panel than in the day view; that's accepted.
  - On the server the process zone is `TZ`; the box already sets `TZ=Europe/Warsaw`. The builder must check
  that Node in the image honors `TZ` (the container's `date` prints UTC, so the OS has no tzdata;
  Node's ICU usually still works). Document `TZ` in the README configuration table.

### API (all behind the existing login)

All analysis responses carry `ETag: "<snapshot version>-<query>"` and `cache-control: no-cache`, and
are gzipped as in 1.7.1. Years are passed as `years=2024,2025`; empty or missing means all.

- `GET /api/summary?years=` → JSON: `version`, `allYears`, `home` (`{code, name}`), `range` (first and
  last time), `stats` (`areaKm2`, `places`, `days`, `points`), `countries` (`[{code, name}]` in today's
  order), `territories` (names), `territoryTotal`, `cities` (`[{id, name, cc, lat, lng}]`),
  `placePins` (`[{name, cc, lat, lng}]`), `bounds` (for fit-to-data), `parts` (files list with point
  counts, for the files list in the panel). `abroadByYear` and `countriesByYear` are always for all
  years, as today.
- `GET /api/fog?years=` → binary, little-endian:
  `u32 nPoints | u32 nSegs | f32 x × n | f32 y × n | u32 segIndex × 2·nSegs`, with x/y in Web Mercator
  0..1 (f32 ≈ 2.4 m at the equator, finer than the 19 m top fog level) and segments as index pairs
  into the points. *(My call)* The browser expands the index pairs into the segment coordinates
  `FogLayer` / `level()` expect, in one loop over segments. This is what `prepare()` produces today, minus the include filtering. The browser
  builds the `prep` object from it without any per-point work and hands it to `FogLayer.setData`.
- `GET /api/pin-trips?city=<id>` or `?lat=&lng=` (plus `years=`, `tz=`) → JSON list of trip lines
  for a pin popup (`tripLines`), with days in `tz`.
- `GET /api/days?years=&tz=` → JSON `[{day, km}]` for the calendar and day navigation (`day` =
  midnight in `tz`, as ms).
- `GET /api/day?d=<midnight in tz, ms>&tz=` → JSON from `day.js`: the track (`t, lat, lng, gap, km,
  stops`) and the smoothed line (`smooth()`). The browser keeps `positionAt` for the playing dot.
- `GET /api/towns?q=` → the Places search results (today's `searchPlaces`, same ranking).
- `GET /api/towns/near?lat=&lng=` → nearest town within 30 km (naming a place picked on the map).
- **Uploads:** `POST /api/sources` takes the raw export file (`application/json`, name in
  `x-source-name`). The server parses it with `parser.js`, stores the blob as today and replies with
  the source. `manual-places.json` is imported into places, as today. Body cap: 512 MB (the box has
  64 GB). The binary upload path and `encodePoints` / `decodePoints` in the browser go away.
- `GET /api/sources/<id>` (raw blob download) and `GET /api/immich` (raw photo list) are no longer
  used by the page. `/api/immich` can stay for scripts; the blob GET can go.

### Browser

- `index.html` loads MapLibre, `fog.js` (for `FogLayer` only; `prepare`, `level` and `stats` stay
  available to the server), `day.js` (for `positionAt`), and `app.js`.
- `app.js` becomes UI. On load and on year change it fetches `/api/summary` and `/api/fog` in
  parallel and renders. The day view fetches `/api/days` and then `/api/day`, caching days already
  seen until the snapshot version changes. Pin popups fetch `/api/pin-trips`.
- *(My call)* `/api/summary` and `/api/fog` both carry the snapshot version (JSON field / response
  header). If they differ because a run finished between the two requests, the page fetches the older
  one again.
- After an upload, delete, places change or Immich sync, the page polls `/api/summary` until
  `version` changes, then reloads the fog. No background polling otherwise.
- Flags are still made from country codes in the browser (`flag()`).

## Acceptance

- **Golden check before moving code.** Run today's browser code on the owner's data, using the copy
  in the scratchpad or a fresh one from the box, and record every number and list in the panel for
  "All" and for two single years and one two-year selection. Also record the pins and three pin
  popups. The server version must produce the same values. Commit the expectations on the repo
  fixture data (`test/fixtures`) as tests, not the owner's data.
- **Timing.** Page load to panel filled is shorter than today on the owner's data. Report before and
  after: transfer size, server compute time, time to first panel.
- An OwnTracks ping during a recalculation answers within its normal time.
- The tests cover: each API endpoint (shape plus one value), the fog binary layout, debounce and
  queue behavior, raw upload parsing, and the dropped static mode (no geography files served).

## Left to the builder

- How the geography files load in Node.
- Module split inside `analysis.js`, and whether the worker gets its own file.
- Exact debounce values within the ranges above.
- Whether the snapshot is also saved to disk to skip the first run after a restart (only if the
  first run takes more than ~2 s on the owner's data).
- Small UI wiring details that keep today's look.
