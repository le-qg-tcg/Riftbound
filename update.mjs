// Récupère chaque jour les cartes, prix et images, et les range dans data/.
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
const CM = process.env.CM_BASE || 'https://downloads.s3.cardmarket.com/productCatalog';
const RC = process.env.RC_BASE || 'https://api.riftcodex.com';
const OR = process.env.OR_BASE || 'https://openrift.app/api/v1';
const wait = ms => new Promise(r => setTimeout(r, ms));
async function json(url) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'riftbound-collection-perso' }, signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) { if (i === 3) throw new Error(url + ' : ' + e.message); await wait(4000 * i); }
  }
}
const norm = s => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
await mkdir('data/h', { recursive: true });

// 1. Cartes et prix : obligatoires. En cas d'échec, rien n'est remplacé.
const [pl, pg] = [await json(CM + '/productList/products_singles_22.json'), await json(CM + '/priceGuide/price_guide_22.json')];
if (!(pl.products?.length > 500) || !(pg.priceGuides?.length > 500)) throw new Error('Fichiers Cardmarket incomplets');
const day = s => String(s).slice(0, 10), v = x => x == null ? '' : x;
const products = pl.products.map(p => ({ id: p.idProduct, name: String(p.name).replace(/[|\r\n]/g, ' '), e: p.idExpansion })).sort((a, b) => a.id - b.id);
const known = new Set(products.map(p => p.id)), guides = pg.priceGuides.filter(p => known.has(p.idProduct));
await writeFile('data/catalog.txt', products.map(p => `${p.id}|${p.name}|${p.e}`).join('\n'));
await writeFile('data/prices.txt', guides.map(p => [p.idProduct, v(p.low), v(p.trend), v(p.avg7), v(p.avg30), v(p['low-foil']), v(p['trend-foil'])].join(',')).join('\n'));

// 2. Historique, un fichier par mois : { date: { id: [tendance, tendance foil, premier prix, premier prix foil] } }
const date = day(pg.createdAt), hf = `data/h/${date.slice(0, 7)}.json`;
let month = {}; try { month = JSON.parse(await readFile(hf, 'utf8')); } catch {}
month[date] = Object.fromEntries(guides.map(p => [p.idProduct, [p.trend || 0, p['trend-foil'] || 0, p.low || 0, p['low-foil'] || 0]]).filter(([, a]) => a.some(x => x > 0)));
await writeFile(hf, JSON.stringify(month));

// 3. Numéro exact des cartes, via OpenRift. data/lang.json : { id Cardmarket: { c: numéro } }
let lang = {}; try { lang = JSON.parse(await readFile('data/lang.json', 'utf8')); } catch {}
try {
  const P = (await json(OR + '/catalog?langs=EN,SC')).printings, L = (await json(OR + '/prices/links')).links, out = {};
  for (const en of [true, false]) for (const [id, x] of Object.entries(P)) {
    const cm = L[id]?.cardmarket?.productId; if (cm && x.publicCode && (x.language === 'EN') === en) out[cm] ||= { c: x.publicCode };
  }
  if (Object.keys(out).length < 300) throw new Error('trop peu de cartes reliées');
  lang = out; await writeFile('data/lang.json', JSON.stringify(out));
  console.log(Object.keys(out).length + ' numéros');
} catch (e) { console.log('::warning::Numéros non mis à jour : ' + e.message); }

// 4. Images : en cas de panne, on garde celles d'hier.
try {
  const sets = (await json(RC + '/sets?size=50')).items, all = new Map;
  for (const s of sets) for (let page = 1, pages = 1; page <= pages; page++) {
    const r = await json(`${RC}/cards?set_id=${encodeURIComponent(s.set_id)}&sort=collector_number&size=100&page=${page}`);
    pages = Math.min(r.pages, 20); r.items.forEach(c => all.set(c.id, c)); await wait(300);
  }
  const byCode = {};
  const PRE = 'https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/', by = {};
  for (const c of all.values()) {
    const u = c.media?.image_url || ''; if (!u.startsWith(PRE)) continue;
    const f = u.slice(PRE.length).split('?')[0]; if (!/^[\w.-]+$/.test(f)) continue;
    if (c.riftbound_id) byCode[c.riftbound_id.toLowerCase()] = f;
    const m = c.metadata || {};
    (by[norm(c.name)] ||= []).push({ f, set: c.set?.set_id, rank: (m.signature ? 2e4 : m.overnumbered ? 1e4 : 0) + (c.collector_number || 0) + (m.alternate_art ? .5 : 0) });
  }
  for (const k in by) by[k].sort((a, b) => a.rank - b.rank);
  const SET = { 6286: ['OGN'], 6289: ['OGS'], 6399: ['SFD'], 6491: ['UNL'], 6587: ['VEN'], 6322: ['OPP', 'PR', 'JDG'], 6483: ['OPP', 'PR', 'JDG'] };
  const groups = {}; for (const p of products) (groups[norm(p.name) + '/' + p.e] ||= []).push(p);
  const img = {};
  for (const g of Object.values(groups)) {
    const list = by[norm(g[0].name)]; if (!list) continue;
    const own = list.filter(c => SET[g[0].e]?.includes(c.set)), use = own.length ? own : list;
    // Cardmarket ne donne pas le numéro : on associe les versions dans l'ordre, et on signale (1) quand ce n'est pas sûr.
    g.forEach((p, i) => { const c = use[own.length ? Math.min(i, use.length - 1) : 0]; img[p.id] = own.length === g.length ? [c.f] : [c.f, 1]; });
  }
  // Avec le numéro exact, l'image est sûre.
  let exact = 0;
  for (const p of products) { const c = lang[p.id]?.c; if (!c) continue; const f = byCode[c.toLowerCase().replace(/-en$/, '').replace('/', '-')]; if (f) { img[p.id] = [f]; exact++; } }
  console.log(exact + ' images exactes');
  if (Object.keys(img).length < 300) throw new Error('trop peu d’images reçues');
  await writeFile('data/images.json', JSON.stringify(img));
  console.log(Object.keys(img).length + ' images');
} catch (e) { console.log('::warning::Images non mises à jour : ' + e.message); }

const months = (await readdir('data/h')).filter(f => /^\d{4}-\d\d\.json$/.test(f)).map(f => f.slice(0, 7)).sort();
await writeFile('data/meta.json', JSON.stringify({ catalog: day(pl.createdAt), prices: date, months }));
console.log(`${products.length} cartes, ${guides.length} prix du ${date}`);
