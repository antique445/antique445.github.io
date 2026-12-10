// Master Set Binder – daily price collector, run by GitHub Actions (.github/workflows/msb-prices.yml).
// Reads the list of sets the app wrote (prices/sets.json), downloads today's prices from TCGdex and keeps
// a rolling window of [day, lowest offer, Cardmarket trend] per card variant in prices/<set>.json.
// The card logic comes from the published app itself (../index.html), so both read prices the same way.
import { readFile, writeFile } from 'node:fs/promises';
import vm from 'node:vm';

const API = 'https://api.tcgdex.net/v2';
const KEEP_DAYS = 60;
const CONCURRENCY = 6;
const here = new URL('./', import.meta.url);

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const shared = html.match(/\/\/ @msb-shared:start[^\n]*\n([\s\S]*?)\/\/ @msb-shared:end/);
if (!shared) throw new Error('index.html nemá zdieľaný kód (@msb-shared) – nahraj na GitHub novšiu verziu appky.');
const ctx = { JA: 'ja:', num: (x) => (typeof x === 'number' && isFinite(x) && x > 0 ? x : null), out: {} };
vm.createContext(ctx);
vm.runInContext(shared[1] + '\nout.normCard = normCard; out.asiaFor = asiaFor; out.ASIA_LANGS = ASIA_LANGS;', ctx);
const { normCard, asiaFor, ASIA_LANGS } = ctx.out;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round2 = (x) => Math.round(x * 100) / 100;
async function getJSON(url, tries = 3) {
  for (let a = 0; ; a++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      if (a >= tries - 1) throw e;
      await sleep(600 * (a + 1) * (a + 1));
    }
  }
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}
// the same calendar day the app uses (the run starts early in the morning, UTC and Central Europe agree on the date)
const day = Math.floor(Date.now() / 864e5);
const fileOf = (id) => id.replace(/[^a-z0-9.-]/gi, '_') + '.json';
// one card variant per line keeps the daily git diff small
const serialize = (o) => '{"v":1,"set":' + JSON.stringify(o.set) + ',"day":' + o.day + ',"cards":' + o.cards + ',"k":{\n'
  + Object.keys(o.k).sort().map((k) => JSON.stringify(k) + ':' + JSON.stringify(o.k[k])).join(',\n') + '\n}}\n';

async function collectSet(id) {
  const ja = id.indexOf('ja:') === 0;
  const code = ja ? id.slice(3) : id;
  let base = API + (ja ? '/ja' : '/en');
  const raw = await getJSON(base + '/sets/' + encodeURIComponent(code));
  let briefs = raw && Array.isArray(raw.cards) ? raw.cards.filter((b) => b && b.id) : [];
  let sl = '';
  if (ja && !briefs.length) {
    // no Japanese card list on TCGdex: the app takes the Taiwanese / Thai / Indonesian printing, and so does this
    const known = asiaFor(code);
    for (const l of known.concat(ASIA_LANGS.filter((x) => known.indexOf(x) < 0))) {
      const alt = await getJSON(API + '/' + l + '/sets/' + encodeURIComponent(code), 2).catch(() => null);
      const more = alt && Array.isArray(alt.cards) ? alt.cards.filter((b) => b && b.id) : [];
      if (more.length) { briefs = more; sl = l; base = API + '/' + l; break; }
    }
  }
  if (!briefs.length) throw new Error('set nemá na TCGdex žiadne karty');
  const today = {};
  let got = 0;
  await pool(briefs, CONCURRENCY, async (b) => {
    const full = await getJSON(base + '/cards/' + encodeURIComponent(b.id)).catch(() => null);
    if (!full) return;
    const c = normCard(full, b, ja, sl);
    got++;
    for (const v of c.v) {
      const lo = v.p[3], tr = v.p[0];
      if (lo == null && tr == null) continue;
      today[c.id + '|' + v.k] = [day, lo == null ? null : round2(lo), tr == null ? null : round2(tr)];
    }
  });
  if (!got) throw new Error('nepodarilo sa stiahnuť ani jednu kartu');

  const path = new URL(fileOf(id), here);
  let prev = null;
  try { prev = JSON.parse(await readFile(path, 'utf8')); } catch (e) { prev = null; }
  const k = prev && prev.k && typeof prev.k === 'object' ? prev.k : {};
  for (const key in today) {
    const arr = Array.isArray(k[key]) ? k[key] : (k[key] = []);
    const row = today[key], last = arr[arr.length - 1];
    if (last && last[0] === day) arr[arr.length - 1] = row;
    else if (!last || last[1] !== row[1] || last[2] !== row[2]) arr.push(row);
  }
  // keep KEEP_DAYS, plus the last point before that window (the price at its start); drop variants gone for a month more
  for (const key in k) {
    const arr = k[key];
    let cut = 0;
    while (cut < arr.length - 1 && arr[cut + 1][0] <= day - KEEP_DAYS) cut++;
    if (cut) arr.splice(0, cut);
    if (!arr.length || (!today[key] && arr[arr.length - 1][0] < day - KEEP_DAYS - 30)) delete k[key];
  }
  await writeFile(path, serialize({ set: id, day, cards: got, k }));
  return got;
}

let cfg = { sets: [] };
try { cfg = JSON.parse(await readFile(new URL('sets.json', here), 'utf8')); } catch (e) { /* no list yet */ }
const sets = (Array.isArray(cfg.sets) ? cfg.sets : []).filter((x) => typeof x === 'string' && x).slice(0, 80);
const status = { day, at: new Date().toISOString(), sets: sets.length, ok: 0, cards: 0, failed: [] };
for (const id of sets) {
  try {
    const n = await collectSet(id);
    status.ok++;
    status.cards += n;
    console.log(id + ': ' + n + ' kariet');
  } catch (e) {
    status.failed.push(id + ': ' + e.message);
    console.error(id + ': ' + e.message);
  }
}
await writeFile(new URL('status.json', here), JSON.stringify(status, null, 1) + '\n');
if (sets.length && !status.ok) process.exit(1);
