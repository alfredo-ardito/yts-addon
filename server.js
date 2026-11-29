// Minimal Stremio addon: YTS catalog + torrent streams. No dependencies.
const http = require('http');
const API = process.env.YTS_API || 'https://movies-api.accel.li/api/v2';
const PORT = +process.env.PORT || 7000;
const TRACKERS = ['udp://open.demonii.com:1337/announce', 'udp://tracker.opentrackr.org:1337/announce',
  'udp://tracker.torrent.eu.org:451/announce', 'udp://open.stealth.si:80/announce', 'udp://exodus.desync.com:6969/announce'];
const GENRES = ['Action','Adventure','Animation','Biography','Comedy','Crime','Documentary','Drama','Family','Fantasy','History','Horror','Music','Mystery','Romance','Sci-Fi','Thriller','War','Western'];
const LANGS = { English: ['en'], Spanish: ['es'], French: ['fr'], German: ['de'], Italian: ['it'], Portuguese: ['pt'],
  Russian: ['ru'], Japanese: ['ja'], Korean: ['ko'], Chinese: ['zh', 'cn'], Hindi: ['hi'], Tamil: ['ta'], Telugu: ['te'],
  Malayalam: ['ml'], Marathi: ['mr'], Punjabi: ['pa'], Dutch: ['nl'], Swedish: ['sv'], Polish: ['pl'], Turkish: ['tr'],
  Thai: ['th'], Arabic: ['ar'], Persian: ['fa'], Hebrew: ['he'] };
// Sort choices, as on the YIFY site. `by`/`order` are the API's; `cmp` orders movies
// inside one release year when "Sort by year" groups the list (the API sorts by a
// single field). "Most downloaded" has no per-movie count in the API's answer, so
// inside a year it falls back to the torrents' seeders.
const seeds = m => m._seeds ?? (m.torrents || []).reduce((n, t) => n + (t.seeds || 0), 0);
const added = m => m.date_uploaded_unix || 0;
const SORTS = {
  'Newest added': { by: 'date_added', order: 'desc', cmp: (a, b) => added(b) - added(a) },
  'Top rated': { by: 'rating', order: 'desc', cmp: (a, b) => b.rating - a.rating },
  'Newest release': { by: 'year', order: 'desc', cmp: (a, b) => added(b) - added(a) },
  'Most downloaded': { by: 'download_count', order: 'desc', cmp: (a, b) => seeds(b) - seeds(a) },
  'A → Z': { by: 'title', order: 'asc', cmp: (a, b) => (a.title_english || a.title).localeCompare(b.title_english || b.title) },
  'Oldest added': { by: 'date_added', order: 'asc', cmp: (a, b) => added(a) - added(b) },
};
// "Top rated" as a switch next to Sort: newest release years first, the best
// rated first inside each year. Only offered where Sort already means "newest"
// (an unset Sort is Newest added); it becomes the old Top rated + Newest first.
const NEWEST_SORTS = ['', 'Newest added', 'Newest release'];
const YEAR_SORTS = { 'Newest first': 'desc' };
const thisYear = new Date().getFullYear() + 1;
const YEARS = Array.from({ length: thisYear - 1919 }, (_, i) => String(thisYear - i));
// Discover shows one select per extra with options; the sort/language/year
// selects need a Discover build that renders them (the genre one is standard).
// An extra with a single option is a switch there (checked = that option), and
// `enabledWhen` ({ extra: [values] }, '' = not set) says when it can be used:
// other clients ignore both.
const manifest = {
  id: 'local.yts.catalog', version: '2.1.0', name: 'YTS', description: 'YTS movie catalog and torrent streams',
  resources: ['catalog', 'stream'], types: ['movie'], idPrefixes: ['tt'],
  catalogs: [{ type: 'movie', id: 'yts', name: 'YTS', extra: [
    { name: 'genre', options: GENRES, isRequired: false },
    { name: 'sort', options: Object.keys(SORTS), isRequired: false },
    { name: 'top_rated', options: ['Top rated'], isRequired: false, enabledWhen: { sort: NEWEST_SORTS } },
    { name: 'language', options: Object.keys(LANGS), isRequired: false },
    { name: 'year', options: YEARS, isRequired: false },
    { name: 'exclude_documentaries', options: ['Exclude documentaries'], isRequired: false },
    { name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] }],
};

async function ytsRaw(params) {
  const u = new URL(API + '/list_movies.json');
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, v);
  const r = await fetch(u, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('YTS API ' + r.status);
  const d = (await r.json()).data || {};
  return { movies: d.movies || [], count: d.movie_count || 0 };
}
const yts = async p => (await ytsRaw(p)).movies;
const parseExtra = s => Object.fromEntries((s || '').split('&').filter(Boolean).map(p => {
  const i = p.indexOf('='); return [p.slice(0, i), decodeURIComponent(p.slice(i + 1))];
}));
const toMeta = m => ({ id: m.imdb_code, type: 'movie', name: m.title_english || m.title, poster: m.medium_cover_image,
  releaseInfo: String(m.year), imdbRating: String(m.rating), genres: m.genres, description: m.summary || undefined });

// Discover asks by "skip" = how many unique items it already holds, and YTS has
// a few duplicate entries, so everything below returns a window that starts
// exactly at `skip` of a de-duplicated list.
const PAGE = 50, WINDOW = 40;
const cache = new Map();           // query key -> { at, list, seen, page, done }
const fresh = c => c && Date.now() - c.at < 15 * 60 * 1000;
const titled = m => m.imdb_code && (m.title_english || m.title) && m.year > 1850;
const isDoc = m => (m.genres || []).includes('Documentary');
const flush = c => { c.cur.sort(c.cmp); c.list.push(...c.cur); c.cur = []; };
// Every list that is not one specific year: scan the API's pages in order, keep
// what matches (language) and remember the progress per query, so `skip` indexes
// straight into one stable list. With yearDir the API is asked for year order and
// each year, once complete, is re-sorted by the chosen sort.
async function scan(ex, sp, yearDir, codes, skip) {
  const key = ['scan', ex.sort, yearDir, ex.genre, ex.language, ex.noDoc, ex.search].join('|');
  let c = cache.get(key);
  if (!fresh(c)) { c = { at: Date.now(), list: [], seen: new Set(), page: 1, done: false, cur: [], curYear: null, cmp: sp.cmp }; cache.set(key, c); }
  if (cache.size > 60) cache.delete(cache.keys().next().value);
  const W = yearDir ? 8 : 4;
  for (let guard = 0; !c.done && c.list.length < skip + WINDOW && guard < (yearDir ? 40 : 12); guard++) {
    const params = { limit: PAGE, sort_by: yearDir ? 'year' : sp.by, order_by: yearDir || sp.order, genre: ex.genre, query_term: ex.search };
    const pages = await Promise.all(Array.from({ length: W }, (_, i) => yts({ ...params, page: c.page + i }).catch(() => null)));
    for (const movies of pages) {
      if (!movies || !movies.length) { c.done = true; break; }
      for (const m of movies) {
        if (!titled(m) || c.seen.has(m.imdb_code) || (codes && !codes.includes(m.language)) || (ex.noDoc && isDoc(m))) continue;
        c.seen.add(m.imdb_code);
        if (yearDir) { if (m.year !== c.curYear) { flush(c); c.curYear = m.year; } c.cur.push(m); } else c.list.push(m);
      }
    }
    c.page += W;
  }
  if (c.done && c.cur.length) flush(c);
  return c.list.slice(skip, skip + WINDOW);
}
// One specific year (optionally with a language): the API lists years in order,
// so find where that year starts, read it to its end and sort it here.
async function byYear(ex, sp, codes, skip) {
  const key = ['year', ex.sort, ex.genre, ex.year, ex.language, ex.noDoc, ex.search].join('|');
  let c = cache.get(key);
  if (!fresh(c)) {
    c = { at: Date.now(), list: [], seen: new Set() };
    const base = { limit: PAGE, sort_by: 'year', genre: ex.genre, query_term: ex.search };
    const y = +ex.year;
    const { count } = await ytsRaw({ ...base, page: 1 });
    // k-ary search for the first page whose newest movie is not newer than y.
    const K = 8;
    let lo = 1, hi = Math.max(1, Math.ceil(count / PAGE));
    while (lo < hi) {
      const probes = [];
      for (let i = 1; i <= K; i++) { const m = lo + Math.floor(((hi - lo) * i) / (K + 1)); if (m >= lo && m < hi && !probes.includes(m)) probes.push(m); }
      if (!probes.length) probes.push(lo);
      const firsts = await Promise.all(probes.map(m => yts({ ...base, page: m }).then(r => r[0]).catch(() => null)));
      let nlo = lo, nhi = hi;
      for (let i = 0; i < probes.length; i++) {
        if (firsts[i] && firsts[i].year > y) nlo = Math.max(nlo, probes[i] + 1); else { nhi = Math.min(nhi, probes[i]); break; }
      }
      if (nlo === lo && nhi === hi) break;
      lo = nlo; hi = nhi;
    }
    const W = 10;
    for (let p = Math.max(1, lo - 1); ; p += W) {
      const pages = await Promise.all(Array.from({ length: W }, (_, i) => yts({ ...base, page: p + i }).catch(() => [])));
      let end = false;
      for (const movies of pages) {
        if (!movies.length) { end = true; break; }
        for (const m of movies) {
          if (m.year !== y || !titled(m) || c.seen.has(m.imdb_code) || (codes && !codes.includes(m.language)) || (ex.noDoc && isDoc(m))) continue;
          c.seen.add(m.imdb_code); c.list.push(m);
        }
        if (movies[movies.length - 1].year < y) { end = true; break; }
      }
      if (end) break;
    }
    c.list.sort(sp.cmp);
    cache.set(key, c);
  }
  return c.list.slice(skip, skip + WINDOW);
}

// ---- Title index -----------------------------------------------------------
// The API only matches whole words in query_term ("matr" finds nothing), so for
// searching the addon keeps a compact copy of every title in memory (about 80k
// movies, a few tens of MB), built in the background at start and refreshed
// every few hours. Until the first build finishes, search falls back to the API.
const norm = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const index = { list: [], ready: false, building: false, at: 0 };
const slim = m => ({ imdb_code: m.imdb_code, title: m.title, title_english: m.title_english, year: m.year, rating: m.rating,
  language: m.language, genres: m.genres, date_uploaded_unix: m.date_uploaded_unix, medium_cover_image: m.medium_cover_image,
  summary: m.summary, _seeds: seeds(m), _n: norm(m.title) + ' ' + norm(m.title_english) });
async function buildIndex() {
  if (index.building) return;
  index.building = true;
  try {
    const { count } = await ytsRaw({ limit: PAGE, page: 1, sort_by: 'date_added' });
    const total = Math.ceil(count / PAGE) + 2;
    const out = [], seen = new Set();
    let next = 1, failed = 0;
    const worker = async () => {
      while (next <= total) {
        const p = next++;
        let movies = null;
        for (let tries = 0; tries < 3 && !movies; tries++) movies = await yts({ limit: PAGE, page: p, sort_by: 'date_added' }).catch(() => null);
        if (!movies) { failed++; continue; }
        for (const m of movies) if (titled(m) && !seen.has(m.imdb_code)) { seen.add(m.imdb_code); out.push(slim(m)); }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    if (failed > total * 0.02) throw new Error(`index incomplete (${failed} of ${total} pages failed)`);
    index.list = out; index.ready = true; index.at = Date.now();
    console.log('title index ready:', out.length, 'movies');
  } catch (e) { console.error('title index:', e.message); }
  finally { index.building = false; }
}
// Rank: whole title, then title start, then a word start, then anywhere inside.
function rank(m, q) {
  const n = m._n;
  if (norm(m.title) === q || norm(m.title_english) === q) return 0;
  if (n.startsWith(q) || n.includes(' ' + q) && n.indexOf(q) === 0) return 1;
  return n.includes(' ' + q) ? 2 : 3;
}
function fromIndex(ex, sp, codes, skip, hasSort) {
  const q = norm(ex.search).trim();
  const tokens = q.split(/\s+/).filter(Boolean);
  const years = ex.year && /^\d{4}$/.test(ex.year) ? +ex.year : null;
  const found = index.list.filter(m => tokens.every(t => m._n.includes(t)) && (!codes || codes.includes(m.language))
    && (!ex.genre || (m.genres || []).includes(ex.genre)) && (!years || m.year === years) && !(ex.noDoc && isDoc(m)));
  if (hasSort) found.sort(sp.cmp);
  else found.sort((a, b) => rank(a, q) - rank(b, q) || b.year - a.year);
  // A search is shown in one list, so answer with a big window: every match for a normal query.
  return found.slice(skip, skip + 300);
}

// The switches, as the engine below understands them. Top rated needs a "newest"
// Sort; excluding documentaries is moot when the genre is Documentary itself.
function withSwitches(ex) {
  const out = { ...ex };
  if (ex.top_rated && NEWEST_SORTS.includes(ex.sort || '')) { out.sort = 'Top rated'; out.sort_by_year = 'Newest first'; }
  if (ex.exclude_documentaries && ex.genre !== 'Documentary') out.noDoc = '1';
  return out;
}

async function catalog(id, rawEx) {
  const ex = withSwitches(rawEx);
  const skip = +ex.skip || 0;
  const sp = SORTS[ex.sort] || SORTS['Newest added'];
  const codes = LANGS[ex.language];
  if (ex.search && index.ready) return { metas: fromIndex(ex, sp, codes, skip, !!SORTS[ex.sort]).map(toMeta) };
  const list = ex.year && /^\d{4}$/.test(ex.year) ? await byYear(ex, sp, codes, skip)
    : await scan(ex, sp, YEAR_SORTS[ex.sort_by_year], codes, skip);
  return { metas: list.map(toMeta) };
}

async function streams(imdb) {
  const movies = await yts({ query_term: imdb, limit: 5 });
  const m = movies.find(x => x.imdb_code === imdb);
  if (!m) return { streams: [] };
  return { streams: (m.torrents || []).map(t => ({
    name: 'YTS ' + t.quality, title: `${m.title_long}\n${t.quality} ${t.type} ${t.size} 👤 ${t.seeds}`,
    infoHash: t.hash.toLowerCase(), sources: TRACKERS.map(x => 'tracker:' + x) })) };
}

http.createServer(async (req, res) => {
  const h = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json', 'Cache-Control': 'max-age=300' };
  const send = (c, o) => { res.writeHead(c, h); res.end(JSON.stringify(o)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, h); return res.end(); }
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  try {
    let m;
    if (p === '/manifest.json') return send(200, manifest);
    if ((m = p.match(/^\/catalog\/movie\/([\w-]+)(?:\/(.*))?\.json$/))) return send(200, await catalog(m[1], parseExtra(m[2])));
    if ((m = p.match(/^\/stream\/movie\/(tt\d+)\.json$/))) return send(200, await streams(m[1]));
    send(404, { error: 'not found' });
  } catch (e) { console.error(e.message); send(502, { error: e.message }); }
}).listen(PORT, () => {
  console.log('yts addon on', PORT);
  buildIndex();
  setInterval(buildIndex, 6 * 60 * 60 * 1000);
});
