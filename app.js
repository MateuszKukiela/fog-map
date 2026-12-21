(function () {
  'use strict';
  const { FogLayer } = window.Fog;
  const { positionAt } = window.FogDay;

  const $ = (id) => document.getElementById(id);
  // The day view and pin dates use this browser's time zone; the panel uses the server's (TZ).
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // summary: /api/summary for the selected years; prep: fog geometry for them; version: the server's
  // analysis snapshot both came from; places: the hand-added places (for the Places dialog).
  const state = { summary: null, prep: null, years: new Set(), version: null, places: [] };
  const NO_POINTS =
    'No location points found. Expected Timeline.json, location-history.json, Records.json, immich-photos.json or manual-places.json.';

  const map = new maplibregl.Map({
    container: 'map',
    style: 'https://tiles.openfreemap.org/styles/liberty',
    center: [15, 50],
    zoom: 3,
    renderWorldCopies: false,
    dragRotate: false,
    pitchWithRotate: false,
    maxPitch: 0,
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  const fog = new FogLayer(map);

  // ---------- loading: everything is computed on the server ----------

  function setStatus(msg, isError) {
    const el = $('status');
    el.textContent = msg || '';
    el.classList.toggle('error', !!isError);
  }

  async function api(method, path, body) {
    const init = { method };
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    const res = await fetch(path, init);
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  }
  const getJson = (path) => api('GET', path);

  // ?a=1&b=2 without the empty ones.
  function query(params) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== '' && v != null) q.set(k, v);
    const str = q.toString();
    return str ? '?' + str : '';
  }
  const yearsParam = () => [...state.years].sort().join(',');

  // A fog part, little-endian: u32 nPoints | u32 nSegs | f32 x × n | f32 y × n | u32 point index × 2·nSegs.
  // Parts are joined into one { x, y, seg } for the fog layer.
  function fogFromBuffers(bufs) {
    const parts = bufs.map((buf) => {
      const dv = new DataView(buf);
      const n = dv.getUint32(0, true),
        m = dv.getUint32(4, true);
      const x = new Float32Array(buf, 8, n),
        y = new Float32Array(buf, 8 + n * 4, n);
      const pairs = new Uint32Array(buf, 8 + n * 8, m * 2);
      const seg = new Float32Array(m * 4);
      for (let k = 0; k < m; k++) {
        const a = pairs[2 * k],
          b = pairs[2 * k + 1];
        seg.set([x[a], y[a], x[b], y[b]], 4 * k);
      }
      return { x, y, seg };
    });
    const join = (key) => {
      const out = new Float32Array(parts.reduce((n, p) => n + p[key].length, 0));
      let at = 0;
      for (const p of parts) {
        out.set(p[key], at);
        at += p[key].length;
      }
      return out;
    };
    return { x: join('x'), y: join('y'), seg: join('seg'), levels: new Map() };
  }

  // One fog part at the address the summary names (its content hash), so the browser keeps it for good:
  // history (before this month) is usually already here. null when the data changed meanwhile.
  async function fetchFogPart(summary, part) {
    const { cutoff } = summary.fog;
    const res = await fetch('api/fog' + query({ part, years: yearsParam(), cutoff, h: summary.fog[part] }));
    if (res.status === 409) return null;
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    return res.arrayBuffer();
  }

  let loadSeq = 0;
  // Summary, then the fog parts it names; only drawing waits for the map.
  async function loadAll(fit) {
    const seq = ++loadSeq;
    const q = query({ years: yearsParam() });
    let summary, bufs;
    for (let tries = 1; ; tries++) {
      summary = await getJson('api/summary' + q);
      bufs = await Promise.all(['history', 'recent'].map((part) => fetchFogPart(summary, part)));
      if (bufs.every(Boolean)) break;
      if (tries === 3) throw new Error('the data kept changing, reload the page');
    }
    if (seq !== loadSeq) return false; // a newer year selection is on its way
    const gone = [...state.years].filter((y) => !summary.allYears.includes(y));
    if (gone.length) {
      // A selected year has no data any more (its file was deleted): show the rest.
      for (const y of gone) state.years.delete(y);
      return loadAll(fit);
    }
    Object.assign(state, { summary, version: summary.version, prep: fogFromBuffers(bufs) });
    const has = summary.parts.length > 0;
    document.body.classList.toggle('has-data', has);
    if (has) {
      renderYears();
      renderAbroad();
      renderCountriesByYear();
      renderStats();
    }
    await mapReady;
    if (seq !== loadSeq) return false;
    fog.setData(has ? state.prep : null);
    setPins();
    if (!has && inDayView()) setView('fog');
    if (has && fit && summary.bounds) fitToData(); // no bounds: Immich connected, no photos yet
    if (inDayView()) showDay(day.cur);
    return true;
  }

  // Loads and shows a load error in the panel; a failed Immich sync shows there too.
  async function load(fit) {
    try {
      if (!(await loadAll(fit))) return; // a newer load owns the status line
      const err = state.summary.immichError;
      setStatus(err ? `Immich: ${err}` : '', !!err);
    } catch (err) {
      setStatus(`Could not load your data from the server: ${err.message}`, true);
    }
  }

  // After an upload, delete, places change or Immich sync the server recalculates (in ~2 s):
  // wait until its snapshot includes every change so far (pending is false), then reload.
  async function refreshAfterChange(fit) {
    setStatus('Updating the map…');
    for (let waited = 0; waited < 60000; waited += 1000) {
      await new Promise((r) => setTimeout(r, 1000));
      const s = await getJson('api/summary' + query({ years: yearsParam() })).catch(() => null);
      if (s && !s.pending) break;
    }
    await load(fit);
  }

  // Uploads each export file as is; the server reads it.
  async function readFiles(files) {
    let added = 0;
    const errors = [];
    for (const f of files) {
      if (!/\.json$/i.test(f.name)) continue;
      setStatus(`Uploading ${f.name} (${(f.size / 1e6).toFixed(1)} MB)…`);
      try {
        const res = await fetch('api/sources', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-source-name': encodeURIComponent(f.name) },
          body: f,
        });
        const json = await res.json().catch(() => ({}));
        if (res.status === 400 && json.error === NO_POINTS) continue; // e.g. an unrelated .json in a dropped folder
        if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
        if (json.places) state.places = json.places; // a manual-places.json adds to the places
        added++;
      } catch (err) {
        console.warn(f.name, err);
        errors.push(`${f.name}: ${err.message}`);
      }
    }
    if (!added) return setStatus(errors.join(' ') || NO_POINTS, true);
    await refreshAfterChange(true);
    if (errors.length) setStatus(errors.join(' '), true);
  }

  // Folder drops (Takeout "Semantic Location History", Photos) arrive as directory entries.
  async function filesFromDrop(dt) {
    const entries = Array.from(dt.items || [])
      .map((i) => i.webkitGetAsEntry?.())
      .filter(Boolean);
    if (!entries.length) return Array.from(dt.files);
    const out = [];
    async function walk(entry) {
      if (entry.isFile) {
        out.push(await new Promise((res, rej) => entry.file(res, rej)));
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        let batch;
        do {
          batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          for (const e of batch) await walk(e);
        } while (batch.length);
      }
    }
    for (const e of entries) await walk(e);
    return out;
  }

  function fitToData() {
    const [w, s, e, n] = state.summary.bounds;
    // Keep the data clear of the panel on wide screens.
    const panel = document.querySelector('.panel').getBoundingClientRect();
    const left = window.innerWidth > 700 && !document.body.classList.contains('collapsed') ? panel.right + 40 : 40;
    map.fitBounds(
      [
        [w, s],
        [e, n],
      ],
      { padding: { top: 60, bottom: 60, right: 60, left }, maxZoom: 12, duration: 0 },
    );
  }

  const flag = (code) => (code ? String.fromCodePoint(...[...code].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65)) : '🏳️');

  const fmt = (n) => Math.round(n).toLocaleString();
  const fmtDate = (t) => new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

  function renderAbroad() {
    const { home, abroadByYear, allYears } = state.summary;
    $('abroad-title').textContent = home ? `days outside ${home.name} ${flag(home.code)}` : 'days abroad';
    const max = Math.max(1, ...Object.values(abroadByYear));
    $('abroad').innerHTML = '';
    for (const y of allYears) {
      const n = abroadByYear[y] || 0;
      const row = document.createElement('div');
      row.className = 'bar-row';
      row.innerHTML = `<span>${y}</span><i style="width:${(n / max) * 100}%"></i><b>${n}</b>`;
      $('abroad').appendChild(row);
    }
  }

  // Newest year first: count, then flags (name on hover), same noise rules as the main count.
  function renderCountriesByYear() {
    const { countriesByYear, allYears } = state.summary;
    $('countries-by-year').innerHTML = '';
    for (const y of allYears.slice().reverse()) {
      const countries = countriesByYear[y] || [];
      const row = document.createElement('div');
      row.className = 'year-row';
      row.innerHTML = `<span>${y}</span><b>${countries.length}</b><div class="flags"></div>`;
      for (const c of countries) {
        const f = document.createElement('span');
        f.textContent = flag(c.code);
        f.title = c.name;
        row.lastChild.appendChild(f);
      }
      $('countries-by-year').appendChild(row);
    }
  }

  function renderStats() {
    const { stats: s, countries, territories, territoryTotal, cities, range, parts } = state.summary;
    $('stat-area').textContent = s.areaKm2 < 10 ? s.areaKm2.toFixed(1) : fmt(s.areaKm2);
    $('stat-places').textContent = fmt(s.places);
    $('stat-days').textContent = fmt(s.days);
    $('stat-points').textContent = fmt(s.points);
    $('stat-countries').textContent = countries.length;
    $('flags').innerHTML = '';
    for (const c of countries) {
      const span = document.createElement('span');
      span.textContent = flag(c.code);
      span.title = c.name;
      $('flags').appendChild(span);
    }
    $('stat-cities').textContent = cities.length;
    $('city-list').textContent = cities.map((c) => `${flag(c.cc)} ${c.name}`).join(' · ');
    $('stat-tcc').textContent = `${territories.length} / ${territoryTotal}`;
    $('tcc-bar').style.width = Math.min(100, territories.length) + '%';
    $('tcc-list').textContent = territories.join(' · ');
    $('range').textContent = range ? `${fmtDate(range.first)} – ${fmtDate(range.last)}` : 'No dates';
    $('files').innerHTML = '';
    for (const p of parts) {
      const li = document.createElement('li');
      const label = document.createElement('span');
      label.textContent =
        p.kind === 'places'
          ? `Places · ${state.places.length.toLocaleString()} added by hand`
          : `${p.name} · ${p.points.toLocaleString()} pts`;
      const x = document.createElement('button');
      x.className = 'remove';
      if (p.kind === 'immich') {
        x.textContent = 'Settings';
        x.title = 'Immich is managed in Settings';
        x.onclick = () => $('open-settings').click();
      } else if (p.kind === 'places') {
        x.textContent = 'Edit';
        x.title = 'Edit your places';
        x.onclick = openPlaces;
      } else {
        x.textContent = '✕';
        x.title = `Remove ${p.name} from the server`;
        x.setAttribute('aria-label', x.title);
        x.onclick = () => removePart(p);
      }
      li.append(label, x);
      $('files').appendChild(li);
    }
  }

  function renderYears() {
    const box = $('years');
    box.innerHTML = '';
    const mk = (label, active, onClick) => {
      const b = document.createElement('button');
      b.className = 'chip' + (active ? ' active' : '');
      b.textContent = label;
      b.onclick = onClick;
      box.appendChild(b);
    };
    mk('All', state.years.size === 0, () => {
      state.years.clear();
      renderYears();
      load(false);
    });
    for (const y of state.summary.allYears) {
      mk(String(y), state.years.has(y), (ev) => {
        // Click = only this year, shift/cmd-click = add to selection.
        if (!(ev.shiftKey || ev.metaKey || ev.ctrlKey)) state.years.clear();
        if (state.years.has(y)) state.years.delete(y);
        else state.years.add(y);
        renderYears();
        load(false);
      });
    }
  }

  // ---------- files and places on the server ----------

  async function removePart(p, refresh = true) {
    try {
      await api('DELETE', 'api/sources/' + p.id);
    } catch (err) {
      setStatus(`Could not remove ${p.name}: ${err.message}`, true);
      return false;
    }
    if (refresh) await refreshAfterChange(false);
    return true;
  }

  async function clearAll() {
    const files = state.summary ? state.summary.parts.filter((p) => p.kind === 'file') : [];
    if (!files.length) return;
    const what = files.length === 1 ? files[0].name : `all ${files.length} uploaded files`;
    if (!confirm(`Delete ${what} from the server?\nImmich photos and your places stay.`)) return;
    for (const p of files) if (!(await removePart(p, false))) break;
    await refreshAfterChange(false);
  }

  async function savePlaces(places) {
    state.places = (await api('PUT', 'api/places', { places })).places;
  }

  // ---------- wiring ----------

  $('pick').onclick = () => $('file').click();
  $('add').onclick = () => $('file').click();
  $('file').onchange = (e) => {
    readFiles(Array.from(e.target.files));
    e.target.value = '';
  };
  $('clear').onclick = () => clearAll();
  $('open-places').onclick = openPlaces;
  $('open-places-empty').onclick = openPlaces;
  $('collapse').onclick = () => document.body.classList.toggle('collapsed');

  const radius = $('radius');
  const radiusVal = () => Math.round(25 * 2 ** (Number(radius.value) / 10)); // 25 m .. 3.2 km
  radius.oninput = () => {
    const m = radiusVal();
    $('radius-out').textContent = m >= 1000 ? (m / 1000).toFixed(1) + ' km' : m + ' m';
    fog.setRadius(m);
  };
  $('opacity').oninput = (e) => {
    $('opacity-out').textContent = e.target.value + '%';
    fog.setOpacity(Number(e.target.value) / 100);
  };
  radius.oninput();

  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    document.body.classList.add('dragging');
  });
  window.addEventListener('dragleave', () => {
    if (--dragDepth <= 0) {
      dragDepth = 0;
      document.body.classList.remove('dragging');
    }
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    readFiles(await filesFromDrop(e.dataTransfer));
  });

  // ---------- pins view: red push-pins on visited cities, like a paper map on the wall ----------

  // Red pins: visited 100k+ cities. Yellow pins: other places you've really been (both from the server).

  function pinImage(light, mid, dark) {
    const s = 2,
      w = 28,
      h = 40; // drawn at 2x for sharp pins on retina screens
    const c = document.createElement('canvas');
    c.width = w * s;
    c.height = h * s;
    const g = c.getContext('2d');
    g.scale(s, s);
    // soft shadow cast on the wall, to the lower right of the head
    g.filter = 'blur(2px)';
    g.fillStyle = 'rgba(0,0,0,.35)';
    g.beginPath();
    g.ellipse(17, 16, 7, 5, 0, 0, 2 * Math.PI);
    g.fill();
    g.filter = 'none';
    // needle, tip at the bottom center = the city
    g.strokeStyle = '#9a9a9a';
    g.lineWidth = 1.6;
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(13, 14);
    g.lineTo(14, h - 1);
    g.stroke();
    // glossy red head
    const grad = g.createRadialGradient(10, 8, 1, 13, 11, 9);
    grad.addColorStop(0, light);
    grad.addColorStop(0.35, mid);
    grad.addColorStop(1, dark);
    g.fillStyle = grad;
    g.beginPath();
    g.arc(13, 11, 8, 0, 2 * Math.PI);
    g.fill();
    g.fillStyle = 'rgba(255,255,255,.75)';
    g.beginPath();
    g.arc(10, 8, 2.2, 0, 2 * Math.PI);
    g.fill();
    return g.getImageData(0, 0, c.width, c.height);
  }

  function addPinsLayer() {
    map.addImage('pin', pinImage('#ff9e94', '#e3201b', '#6e0000'), { pixelRatio: 2 });
    map.addSource('pins', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'pins',
      type: 'symbol',
      source: 'pins',
      layout: {
        visibility: 'none',
        'icon-image': 'pin',
        'icon-anchor': 'bottom',
        'icon-allow-overlap': true,
        'icon-size': ['interpolate', ['linear'], ['zoom'], 2, 0.55, 8, 1],
        'symbol-sort-key': ['-', 0, ['get', 'lat']], // southern pins in front, like on a wall
      },
    });
    map.on('click', 'pins', async (e) => {
      const p = e.features[0].properties;
      const box = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = `${flag(p.cc)} ${p.name}`;
      box.appendChild(title);
      new maplibregl.Popup({ offset: [0, -30] }).setLngLat([p.lng, p.lat]).setDOMContent(box).addTo(map);
      const pin = p.kind === 'city' ? { city: p.ci } : { lat: p.lat, lng: p.lng };
      let lines;
      try {
        const { trips, more } = await getJson('api/pin-trips' + query({ ...pin, years: yearsParam(), tz }));
        lines = trips.map(([a, b]) => (a === b ? fmtDay(a) : `${fmtDay(a)} – ${fmtDay(b)}`));
        if (more) lines.push(`+ ${more} earlier trips`);
      } catch (err) {
        lines = [err.message];
      }
      for (const line of lines) {
        const div = document.createElement('div');
        div.className = 'pin-date';
        div.textContent = line;
        box.appendChild(div);
      }
    });
    map.on('mouseenter', 'pins', () => {
      map.getCanvas().style.cursor = 'pointer';
    });
    map.on('mouseleave', 'pins', () => {
      map.getCanvas().style.cursor = '';
    });
  }

  function setPins() {
    const src = map.getSource('pins');
    if (!src) return;
    const { cities, placePins } = state.summary;
    const feature = (kind, c) => ({
      type: 'Feature',
      properties: { kind, name: c.name, cc: c.cc, lat: c.lat, lng: c.lng, ci: kind === 'city' ? c.id : -1 },
      geometry: { type: 'Point', coordinates: [c.lng, c.lat] },
    });
    src.setData({
      type: 'FeatureCollection',
      features: [...cities.map((c) => feature('city', c)), ...placePins.map((c) => feature('place', c))],
    });
  }

  function setView(view) {
    fog.setVisible(view === 'fog');
    map.setLayoutProperty('pins', 'visibility', view === 'pins' ? 'visible' : 'none');
    for (const id of DAY_LAYERS) map.setLayoutProperty(id, 'visibility', view === 'day' ? 'visible' : 'none');
    for (const b of document.querySelectorAll('#view button')) b.classList.toggle('active', b.dataset.view === view);
    const wasDay = document.body.classList.contains('day-mode');
    document.body.classList.toggle('day-mode', view === 'day');
    $('daybar').hidden = view !== 'day';
    if (view === 'day' && !wasDay) {
      // Give the map the room: collapse the panel while the day is open, restore it after.
      day.collapsed = document.body.classList.contains('collapsed');
      document.body.classList.add('collapsed');
      showDay(day.cur, true); // adds the dot once the day is drawn
    } else if (view !== 'day' && wasDay) {
      stopPlay();
      closeCal();
      day.dot.remove();
      day.dotOn = false;
      document.body.classList.toggle('collapsed', day.collapsed);
    }
  }
  for (const b of document.querySelectorAll('#view button')) b.onclick = () => setView(b.dataset.view);

  // ---------- day view: one day's route, retraced hour by hour ----------

  // Route color by hour of day; the bar's rail in index.html uses the same stops.
  const HOUR_COLOR = ['interpolate-hcl', ['linear'], ['get', 'h'], 0, '#3b4a9a', 6, '#7cc4ff', 12, '#ffd27c', 18, '#ff8a5c', 24, '#6a4fb3'];
  const DAY_LAYERS = ['day-gaps', 'day-glow', 'day-line', 'day-stops'];
  const PLAY_MS = 20000; // a day's movement plays in about this long
  // keys: days with data (start of day in this browser's zone, from the server), km per day, and the
  // key for each local date; listKey: the snapshot + years they're for; tracks: fetched days;
  // cur: shown day; tr: its track; line: tr smoothed, for drawing and the moving dot.
  const day = {
    keys: [],
    km: new Map(),
    byDate: new Map(),
    listKey: null,
    tracks: new Map(),
    seq: 0,
    dotOn: false,
    cur: null,
    tr: null,
    line: null,
    time: 0,
    month: 0,
    playing: 0,
    dot: null,
    collapsed: false,
  };

  const fmtTime = (t) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const fmtDur = (ms) => {
    const m = Math.round(ms / 60000);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
  };
  const monthOf = (t) => new Date(new Date(t).getFullYear(), new Date(t).getMonth(), 1).getTime();
  const inDayView = () => document.body.classList.contains('day-mode');

  // The nearest town within 30 km, or null.
  const townNear = (lat, lng) => getJson('api/towns/near' + query({ lat, lng })).catch(() => null);

  function addDayLayers() {
    const empty = { type: 'FeatureCollection', features: [] };
    map.addSource('day-route', { type: 'geojson', data: empty });
    map.addSource('day-stops', { type: 'geojson', data: empty });
    const line = { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' };
    const solid = ['!', ['get', 'gap']];
    // Stretches with no data in between: a faint dashed line, not a made-up route.
    map.addLayer({
      id: 'day-gaps',
      type: 'line',
      source: 'day-route',
      filter: ['get', 'gap'],
      layout: { visibility: 'none' },
      paint: { 'line-color': HOUR_COLOR, 'line-width': 3.5, 'line-opacity': 0.9, 'line-dasharray': [2, 1.5] },
    });
    map.addLayer({
      id: 'day-glow',
      type: 'line',
      source: 'day-route',
      filter: solid,
      layout: line,
      paint: { 'line-color': HOUR_COLOR, 'line-width': 14, 'line-blur': 10, 'line-opacity': 0.45 },
    });
    map.addLayer({
      id: 'day-line',
      type: 'line',
      source: 'day-route',
      filter: solid,
      layout: line,
      paint: { 'line-color': HOUR_COLOR, 'line-width': 4 },
    });
    map.addLayer({
      id: 'day-stops',
      type: 'circle',
      source: 'day-stops',
      layout: { visibility: 'none' },
      paint: { 'circle-radius': 6, 'circle-color': '#fff', 'circle-stroke-width': 3, 'circle-stroke-color': '#0d1220' },
    });
    map.on('click', 'day-stops', (e) => {
      const s = day.tr.stops[e.features[0].properties.i];
      const box = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = 'Stop';
      townNear(s.lat, s.lng).then((town) => {
        if (town) title.textContent = town[0];
      });
      const when = document.createElement('div');
      when.className = 'pin-date';
      when.textContent = `${fmtTime(s.from)} – ${fmtTime(s.to)} · ${fmtDur(s.to - s.from)}`;
      box.append(title, when);
      new maplibregl.Popup({ offset: 12 }).setLngLat([s.lng, s.lat]).setDOMContent(box).addTo(map);
      stopPlay();
      setTime(s.from);
    });
    map.on('mouseenter', 'day-stops', () => {
      map.getCanvas().style.cursor = 'pointer';
    });
    map.on('mouseleave', 'day-stops', () => {
      map.getCanvas().style.cursor = '';
    });
    const dot = document.createElement('div');
    dot.className = 'day-dot';
    day.dot = new maplibregl.Marker({ element: dot });
  }

  // The day list for the current data and years, fetched once per snapshot and selection.
  async function loadDays() {
    const key = state.version + '|' + yearsParam();
    if (day.listKey === key) return;
    const list = await getJson('api/days' + query({ years: yearsParam(), tz }));
    day.keys = list.map((x) => x.day);
    day.km = new Map(list.map((x) => [x.day, x.km]));
    day.byDate = new Map(list.map((x) => [new Date(x.day).toDateString(), x.day]));
    day.tracks.clear();
    day.listKey = key;
  }

  async function dayTrack(d) {
    let got = day.tracks.get(d);
    if (!got) {
      got = await getJson('api/day' + query({ d, tz, years: yearsParam() }));
      day.tracks.set(d, got);
    }
    return got;
  }

  // Shows day d (start of day), or the latest day when d has no data; fit zooms to the day.
  async function showDay(d, fit) {
    const seq = ++day.seq;
    let got;
    try {
      await loadDays();
      if (!day.keys.length) return setView('fog');
      if (!day.km.has(d)) d = day.keys[day.keys.length - 1];
      got = await dayTrack(d);
    } catch (err) {
      return setStatus(`Could not load the day: ${err.message}`, true);
    }
    if (seq !== day.seq || !inDayView()) return; // another day was asked for meanwhile
    stopPlay();
    const keep = d === day.cur && day.tr; // same day redrawn after a data change: keep the time
    day.cur = d;
    const tr = got.track;
    day.tr = tr;
    day.line = got.line;
    const route = [];
    const seg = (p, k, gap) =>
      route.push({
        type: 'Feature',
        properties: { h: (p.t[k] - d) / 3600000, gap },
        geometry: {
          type: 'LineString',
          coordinates: [
            [p.lng[k], p.lat[k]],
            [p.lng[k + 1], p.lat[k + 1]],
          ],
        },
      });
    for (let k = 0; k + 1 < day.line.t.length; k++) if (day.line.link[k]) seg(day.line, k, false);
    for (let k = 0; k + 1 < tr.t.length; k++) if (tr.gap[k]) seg(tr, k, true);
    map.getSource('day-route').setData({ type: 'FeatureCollection', features: route });
    map.getSource('day-stops').setData({
      type: 'FeatureCollection',
      features: tr.stops.map((s, i) => ({ type: 'Feature', properties: { i }, geometry: { type: 'Point', coordinates: [s.lng, s.lat] } })),
    });

    $('day-date').textContent = new Date(d).toLocaleDateString(undefined, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
    const i = day.keys.indexOf(d);
    $('day-prev').disabled = i <= 0;
    $('day-next').disabled = i >= day.keys.length - 1;

    const chips = $('day-chips');
    chips.replaceChildren();
    const chip = (value, label) => {
      const span = document.createElement('span');
      const b = document.createElement('b');
      b.textContent = value;
      span.append(b, label);
      chips.append(span);
    };
    chip(tr.km < 10 ? tr.km.toFixed(1) : String(Math.round(tr.km)), ' km');
    chip(String(tr.stops.length), tr.stops.length === 1 ? ' stop' : ' stops');
    chip(`${fmtTime(tr.t[0])} – ${fmtTime(tr.t[tr.t.length - 1])}`, '');

    $('day-marks').replaceChildren(
      ...tr.stops.map((s) => {
        const el = document.createElement('div');
        el.className = 'day-stop';
        el.style.left = (100 * (s.from - d)) / 864e5 + '%';
        el.style.width = (100 * (s.to - s.from)) / 864e5 + '%';
        return el;
      }),
    );

    setTime(keep ? day.time : tr.t[0]);
    if (!day.dotOn) {
      day.dot.addTo(map);
      day.dotOn = true;
    }
    if (fit) {
      let s = 90,
        n = -90,
        w = 180,
        e = -180;
      for (let k = 0; k < tr.t.length; k++) {
        s = Math.min(s, tr.lat[k]);
        n = Math.max(n, tr.lat[k]);
        w = Math.min(w, tr.lng[k]);
        e = Math.max(e, tr.lng[k]);
      }
      const small = window.innerWidth <= 520;
      map.fitBounds(
        [
          [w, s],
          [e, n],
        ],
        { padding: { top: 60, bottom: 200, left: small ? 30 : 60, right: small ? 30 : 60 }, maxZoom: 15, duration: 800 },
      );
    }
  }

  function setTime(t) {
    day.time = t;
    const [lat, lng] = positionAt(day.line, t);
    day.dot.setLngLat([lng, lat]);
    $('day-time').value = Math.round((t - day.cur) / 60000);
    $('day-clock').textContent = fmtTime(t);
  }

  function play() {
    const first = day.tr.t[0],
      last = day.tr.t[day.tr.t.length - 1];
    if (day.time >= last || day.time < first) day.time = first;
    const speed = Math.max(last - first, 3600000) / PLAY_MS; // day time per real ms
    let prev = performance.now();
    $('day-play').textContent = '❚❚';
    $('day-play').setAttribute('aria-label', 'Pause');
    const step = (now) => {
      const t = Math.min(last, day.time + (now - prev) * speed);
      prev = now;
      setTime(t);
      // Keep the dot on screen while the day plays.
      const ll = day.dot.getLngLat();
      if (!map.isMoving() && !map.getBounds().contains(ll)) map.easeTo({ center: ll, duration: 600 });
      if (t >= last) stopPlay();
      else day.playing = requestAnimationFrame(step);
    };
    day.playing = requestAnimationFrame(step);
  }

  function stopPlay() {
    cancelAnimationFrame(day.playing);
    day.playing = 0;
    $('day-play').textContent = '▶';
    $('day-play').setAttribute('aria-label', 'Play the day');
  }

  function renderCal() {
    const m = new Date(day.month);
    $('cal-title').textContent = m.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    $('cal-prev').disabled = day.month <= monthOf(day.keys[0]);
    $('cal-next').disabled = day.month >= monthOf(day.keys[day.keys.length - 1]);
    const grid = $('cal-grid');
    grid.replaceChildren();
    for (let k = 0; k < 7; k++) {
      const span = document.createElement('span');
      span.textContent = new Date(2024, 0, 1 + k).toLocaleDateString(undefined, { weekday: 'narrow' }); // 1 Jan 2024 was a Monday
      grid.append(span);
    }
    for (let k = (m.getDay() + 6) % 7; k > 0; k--) grid.append(document.createElement('i'));
    const count = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
    for (let dd = 1; dd <= count; dd++) {
      const d = day.byDate.get(new Date(m.getFullYear(), m.getMonth(), dd).toDateString());
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = dd;
      if (d !== undefined) {
        const km = day.km.get(d);
        b.className = km < 2 ? 'l1' : km < 15 ? 'l2' : 'l3'; // shaded by how far you moved
        b.title = `${km.toFixed(1)} km`;
        b.onclick = () => {
          closeCal();
          showDay(d, true);
        };
      } else b.disabled = true;
      if (d === day.cur) b.classList.add('sel');
      grid.append(b);
    }
  }

  function closeCal() {
    $('day-cal').hidden = true;
    $('day-date').setAttribute('aria-expanded', 'false');
  }

  $('day-date').onclick = () => {
    if (!$('day-cal').hidden) return closeCal();
    day.month = monthOf(day.cur);
    renderCal();
    $('day-cal').hidden = false;
    $('day-date').setAttribute('aria-expanded', 'true');
  };
  const shiftMonth = (by) => {
    const m = new Date(day.month);
    day.month = new Date(m.getFullYear(), m.getMonth() + by, 1).getTime();
    renderCal();
  };
  $('cal-prev').onclick = () => shiftMonth(-1);
  $('cal-next').onclick = () => shiftMonth(1);
  document.addEventListener('pointerdown', (e) => {
    if (!$('day-cal').hidden && !e.target.closest('#day-cal, #day-date')) closeCal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeCal();
  });
  $('day-prev').onclick = () => showDay(day.keys[day.keys.indexOf(day.cur) - 1], true);
  $('day-next').onclick = () => showDay(day.keys[day.keys.indexOf(day.cur) + 1], true);
  $('day-close').onclick = () => setView('fog');
  $('day-play').onclick = () => (day.playing ? stopPlay() : play());
  $('day-time').oninput = (e) => {
    stopPlay();
    setTime(day.cur + Number(e.target.value) * 60000);
  };

  // Settings Save / Sync now: the server fetches the photos; returns their count, or null after
  // showing the error in the panel.
  async function syncImmich() {
    try {
      setStatus('Loading photos from Immich…');
      const { photos } = await api('POST', 'api/immich/sync', {});
      refreshAfterChange(!state.summary?.parts.length);
      return photos;
    } catch (err) {
      setStatus(`Immich: ${err.message}`, true);
      refreshAfterChange(false); // Save already dropped the old server's photos
      return null;
    }
  }

  // ---------- settings dialog ----------

  const dialog = $('settings');
  let immichCfg = null;
  let ownTracksCfg = null;

  async function initSettings() {
    try {
      const res = await fetch('api/settings');
      if (!res.ok) return;
      ({ immich: immichCfg, owntracks: ownTracksCfg } = await res.json());
    } catch {
      return;
    }
    document.body.classList.add('server');
    $('open-settings').hidden = false;
    renderImmich();
    if (location.hash === '#settings') $('open-settings').click(); // direct link to settings
  }

  function renderImmich() {
    const c = immichCfg;
    const el = $('immich-state');
    el.textContent = c.hasKey ? `Connected · ${new URL(c.url).host}` + (c.source === 'env' ? ' (from environment)' : '') : 'Not connected';
    el.classList.toggle('on', c.hasKey);
    $('immich-url').value = c.url;
    $('immich-key').value = '';
    $('immich-key').placeholder = c.hasKey ? 'Saved · leave empty to keep it' : 'Paste your API key';
    $('immich-disconnect').hidden = !c.hasKey;
    $('immich-sync').hidden = !c.hasKey;
  }

  function renderOwnTracks() {
    const c = ownTracksCfg;
    const el = $('ot-state');
    el.textContent = !c.enabled
      ? 'Off'
      : c.points
        ? `${c.points.toLocaleString()} points · last ${new Date(c.lastAt).toLocaleString()}`
        : 'Waiting for the first point';
    el.classList.toggle('on', c.points > 0);
    $('ot-off').hidden = c.enabled;
    $('ot-on').hidden = !c.enabled;
    const url = new URL('api/owntracks', location.href).href;
    $('ot-url').value = url;
    $('ot-user').value = c.user;
    // OwnTracks imports this config when the link is opened on the phone (mode 3 = HTTP); the password is typed in the app.
    const cfg = { _type: 'configuration', mode: 3, url, auth: true, usePassword: true, username: c.user };
    $('ot-setup').onclick = () => {
      location.href = 'owntracks:///config?inline=' + encodeURIComponent(btoa(JSON.stringify(cfg)));
    };
  }

  function immichMsg(text, kind) {
    const el = $('immich-msg');
    el.textContent = text;
    el.className = 'msg' + (kind ? ' ' + kind : '');
  }

  async function immichBusy(label, fn) {
    const buttons = dialog.querySelectorAll('.dlg-actions button');
    for (const b of buttons) b.disabled = true;
    immichMsg(label);
    try {
      await fn();
    } catch {
      immichMsg('Could not reach the fog map server.', 'err');
    } finally {
      for (const b of buttons) b.disabled = false;
    }
  }

  async function settingsCall(method, body) {
    const res = await fetch('api/settings/immich', {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    return [res.ok, await res.json().catch(() => ({}))];
  }

  function submitImmich(test) {
    const urlInput = $('immich-url');
    const url = urlInput.value.trim();
    urlInput.setAttribute('aria-invalid', String(!url));
    if (!url) return immichMsg('Enter your Immich server URL.', 'err');
    return immichBusy(test ? 'Testing connection…' : 'Checking and saving…', async () => {
      const [ok, body] = await settingsCall('POST', { url, apiKey: $('immich-key').value, test });
      if (!ok) return immichMsg(body.error || 'Something went wrong.', 'err');
      if (test) return immichMsg(`Connection works. Signed in as ${body.user}.`, 'ok');
      immichCfg = body.immich;
      renderImmich();
      immichMsg(`Saved. Signed in as ${body.user}. Loading photos, the first sync can take a minute…`, 'ok');
      const n = await syncImmich();
      immichMsg(
        n != null
          ? `Saved. ${n.toLocaleString()} geotagged photos loaded.`
          : 'Saved, but loading photos failed. See the message in the panel.',
        n != null ? 'ok' : 'err',
      );
    });
  }

  $('open-settings').onclick = () => {
    immichMsg('');
    renderImmich();
    renderOwnTracks();
    dialog.showModal();
    // Refresh the phone status, it changes as points arrive.
    fetch('api/settings')
      .then((r) => r.json())
      .then((s) => {
        ownTracksCfg = s.owntracks;
        renderOwnTracks();
      })
      .catch(() => {});
  };
  $('settings-close').onclick = () => dialog.close();
  $('immich-form').onsubmit = (e) => {
    e.preventDefault();
    submitImmich(false);
  };
  $('immich-test').onclick = () => submitImmich(true);
  $('immich-sync').onclick = () =>
    immichBusy('Syncing photos from Immich…', async () => {
      const n = await syncImmich();
      immichMsg(
        n != null ? `Synced. ${n.toLocaleString()} geotagged photos.` : 'Sync failed. See the message in the panel.',
        n != null ? 'ok' : 'err',
      );
    });
  $('immich-disconnect').onclick = () =>
    immichBusy('Disconnecting…', async () => {
      const [ok, body] = await settingsCall('DELETE');
      if (!ok) return immichMsg(body.error || 'Something went wrong.', 'err');
      immichCfg = body.immich;
      renderImmich();
      refreshAfterChange(false);
      immichMsg('Disconnected. The saved API key was deleted from the server.', 'ok');
    });

  // ---------- places dialog: trips that aren't in any export, stored on the server ----------

  const placesDlg = $('places-dlg');
  const form = { index: -1, name: '', lat: null, lng: null }; // index >= 0 while editing

  const fmtDay = (d) =>
    new Date(d + 'T00:00:00Z').toLocaleDateString(undefined, { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
  const fmtStay = (p) => (p.to ? `${fmtDay(p.date)} – ${fmtDay(p.to)}` : fmtDay(p.date));

  function openPlaces() {
    resetPlaceForm();
    renderPlaces();
    placesDlg.showModal();
  }

  function placeMsg(text, kind) {
    $('place-msg').textContent = text;
    $('place-msg').className = 'msg' + (kind ? ' ' + kind : '');
  }

  function renderPlaces() {
    const list = $('places-list');
    list.innerHTML = '';
    $('places-empty').hidden = state.places.length > 0;
    const order = state.places.map((_, i) => i).sort((a, b) => state.places[b].date.localeCompare(state.places[a].date));
    for (const i of order) {
      const p = state.places[i];
      const li = document.createElement('li');
      const text = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = p.name;
      const when = document.createElement('span');
      when.textContent = fmtStay(p);
      text.append(name, when);
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'link';
      edit.textContent = 'Edit';
      edit.onclick = () => editPlace(i);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'link-danger';
      del.textContent = 'Delete';
      del.onclick = () => deletePlace(i);
      li.append(text, edit, del);
      list.appendChild(li);
    }
  }

  function renderPlaceForm() {
    $('place-form-title').textContent = form.index >= 0 ? 'Edit place' : 'Add a place';
    $('place-save').textContent = form.index >= 0 ? 'Save changes' : 'Add place';
    $('place-cancel').hidden = form.index < 0;
    $('place-coords').textContent =
      form.lat == null ? 'No location yet: search above or pick it on the map.' : `📍 ${form.lat.toFixed(4)}, ${form.lng.toFixed(4)}`;
  }

  function resetPlaceForm() {
    Object.assign(form, { index: -1, name: '', lat: null, lng: null });
    $('place-search').value = '';
    $('place-from').value = '';
    $('place-to').value = '';
    hideSuggestions();
    placeMsg('');
    renderPlaceForm();
  }

  function editPlace(i) {
    const p = state.places[i];
    Object.assign(form, { index: i, name: p.name, lat: p.lat, lng: p.lng });
    $('place-search').value = p.name;
    $('place-from').value = p.date;
    $('place-to').value = p.to || '';
    placeMsg('');
    renderPlaceForm();
    $('place-search').focus();
  }

  async function deletePlace(i) {
    if (!confirm(`Delete ${state.places[i].name} (${fmtStay(state.places[i])})?`)) return;
    try {
      await savePlaces(state.places.filter((_, j) => j !== i));
      if (form.index === i) resetPlaceForm();
      else if (form.index > i) form.index--;
      renderPlaces();
      refreshAfterChange(false);
    } catch (err) {
      placeMsg(err.message, 'err');
    }
  }

  let suggestions = [];
  let active = -1;
  function hideSuggestions() {
    $('place-suggest').hidden = true;
    $('place-search').setAttribute('aria-expanded', 'false');
    active = -1;
  }

  function showSuggestions() {
    const box = $('place-suggest');
    box.innerHTML = '';
    suggestions.forEach(([name, cc, lat, lng], i) => {
      const li = document.createElement('li');
      li.role = 'option';
      li.id = 'place-opt-' + i;
      li.className = i === active ? 'active' : '';
      li.textContent = `${flag(cc)} ${name}`;
      const small = document.createElement('small');
      small.textContent = `${lat.toFixed(2)}, ${lng.toFixed(2)}`;
      li.appendChild(small);
      li.onmousedown = (e) => {
        e.preventDefault();
        choose(i);
      };
      box.appendChild(li);
    });
    box.hidden = suggestions.length === 0;
    $('place-search').setAttribute('aria-expanded', String(!box.hidden));
    $('place-search').setAttribute('aria-activedescendant', active >= 0 ? 'place-opt-' + active : '');
  }

  function choose(i) {
    const [name, , lat, lng] = suggestions[i];
    Object.assign(form, { name, lat, lng });
    $('place-search').value = name;
    hideSuggestions();
    renderPlaceForm();
    $('place-from').focus();
  }

  // Town search on the server: exact name first, then capitals, then bigger places.
  let searchTimer = 0,
    searchSeq = 0;
  $('place-search').oninput = (e) => {
    form.name = e.target.value;
    const q = e.target.value,
      seq = ++searchSeq;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      const hits = q.trim().length < 2 ? [] : await getJson('api/towns' + query({ q })).catch(() => []);
      if (seq !== searchSeq) return; // typed on meanwhile
      suggestions = hits;
      active = -1;
      showSuggestions();
    }, 150);
  };
  $('place-search').onkeydown = (e) => {
    if ($('place-suggest').hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length;
      showSuggestions();
    } else if (e.key === 'Enter' && active >= 0) {
      e.preventDefault();
      choose(active);
    } else if (e.key === 'Escape') {
      e.preventDefault(); // close the list, not the dialog
      hideSuggestions();
    }
  };
  $('place-search').onblur = () => setTimeout(hideSuggestions, 100);

  // Pick on map: hide the dialog, take one click on the map, come back.
  $('place-pick').onclick = () => {
    placesDlg.close();
    document.body.classList.add('picking');
    const banner = $('pick-banner');
    banner.hidden = false;
    const finish = async (lngLat) => {
      map.off('click', onClick);
      window.removeEventListener('keydown', onKey);
      document.body.classList.remove('picking');
      banner.hidden = true;
      if (lngLat) {
        form.lat = lngLat.lat;
        form.lng = lngLat.lng;
        if (!$('place-search').value.trim()) {
          const town = await townNear(form.lat, form.lng);
          if (town) $('place-search').value = form.name = town[0];
        }
      }
      placesDlg.showModal();
      renderPlaceForm();
    };
    const onClick = (e) => finish(e.lngLat);
    const onKey = (e) => {
      if (e.key === 'Escape') finish(null);
    };
    map.on('click', onClick);
    window.addEventListener('keydown', onKey);
  };

  $('place-form').onsubmit = async (e) => {
    e.preventDefault();
    const name = $('place-search').value.trim();
    const date = $('place-from').value,
      to = $('place-to').value;
    if (!name) return placeMsg('Give the place a name.', 'err');
    if (form.lat == null) return placeMsg('Choose a location: search for a town or pick it on the map.', 'err');
    if (!date) return placeMsg('Enter the date you were there (or the first day).', 'err');
    if (to && to < date) return placeMsg('The end date is before the start date.', 'err');
    const place = { name, lat: +form.lat.toFixed(5), lng: +form.lng.toFixed(5), date, ...(to && to !== date ? { to } : {}) };
    const next = form.index >= 0 ? state.places.map((p, i) => (i === form.index ? place : p)) : [...state.places, place];
    $('place-save').disabled = true;
    try {
      await savePlaces(next);
      const verb = form.index >= 0 ? 'Saved' : 'Added';
      resetPlaceForm();
      placeMsg(`${verb} ${name}.`, 'ok');
      renderPlaces();
      refreshAfterChange(false);
    } catch (err) {
      placeMsg(err.message, 'err');
    } finally {
      $('place-save').disabled = false;
    }
  };
  $('place-cancel').onclick = resetPlaceForm;
  $('places-close').onclick = () => placesDlg.close();

  const mapReady = new Promise((resolve) =>
    map.on('load', () => {
      addPinsLayer();
      addDayLayers();
      if (location.hash === '#pins') setView('pins'); // direct link to the pins view
      resolve();
    }),
  );
  initSettings();
  load(true);
  getJson('api/places')
    .then(({ places }) => {
      state.places = places;
      if (state.summary?.parts.length) renderStats(); // the places count in the files list
    })
    .catch(() => {});
})();
