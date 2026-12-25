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

// 2. Historique, un fichier par mois : { date: { id: [tendance, tendance foil] } }
const date = day(pg.createdAt), hf = `data/h/${date.slice(0, 7)}.json`;
let month = {}; try { month = JSON.parse(await readFile(hf, 'utf8')); } catch {}
month[date] = Object.fromEntries(guides.filter(p => p.trend != null).map(p => [p.idProduct, p['trend-foil'] > 0 ? [p.trend, p['trend-foil']] : [p.trend]]));
await writeFile(hf, JSON.stringify(month));

// 3. Prix par langue (offre la plus basse CardTrader, en euros) et numéro exact des cartes, via OpenRift.
//    data/lang.json : { id Cardmarket: { c: numéro, SC: [normal, foil], EN: [...] } }
let lang = {}; try { lang = JSON.parse(await readFile('data/lang.json', 'utf8')); } catch {}
try {
  const cat = await json(OR + '/catalog?langs=EN,SC,TC,KR,FR'), pr = await json(OR + '/prices'), li = await json(OR + '/prices/links');
  if (pr.currencies?.cardtrader && pr.currencies.cardtrader !== 'EUR') throw new Error('devise inattendue');
  const P = cat.printings, L = li.links, sets = Object.fromEntries((cat.sets || []).map(x => [x.id, x.slug]));
  const same = x => [x.cardId, x.setId, x.shortCode, x.artVariant, x.isSigned, x.size, [...(x.markers || [])].map(m => m.slug || m).sort()].join('|');
  const byKey = {}, toKey = {};
  for (const [id, x] of Object.entries(P)) {
    const k = same(x); (byKey[k] ||= []).push([id, x]);
    const cm = L[id]?.cardmarket?.productId; if (cm) (toKey[cm] ||= {})[k] = (toKey[cm][k] || 0) + (x.language === 'EN' ? 10 : 1);
  }
  const out = {};
  for (const [cm, ks] of Object.entries(toKey)) {
    const o = {}; let best = null;
    for (const k of Object.keys(ks).sort((a, b) => ks[b] - ks[a])) for (const [id, x] of byKey[k]) {
      best ||= x.publicCode;
      const c = pr.prices[id]?.cardtrader; if (!(c > 0)) continue;
      const i = x.finish === 'normal' ? 0 : 1, a = (o[x.language] ||= [null, null]);
      a[i] = a[i] == null ? c / 100 : Math.min(a[i], c / 100);
    }
    out[cm] = { c: best, ...o };
  }
  const n = Object.keys(out).length, zh = Object.values(out).filter(o => o.SC).length;
  if (n < 300) throw new Error('trop peu de cartes reliées (' + n + ')');
  lang = out; await writeFile('data/lang.json', JSON.stringify(out));
  const lf = hf.replace('data/h/', 'data/hl/'); await mkdir('data/hl', { recursive: true });
  let lm = {}; try { lm = JSON.parse(await readFile(lf, 'utf8')); } catch {}
  lm[date] = Object.fromEntries(Object.entries(out).filter(([, o]) => o.SC || o.TC || o.KR).map(([k, o]) => [k, { ...(o.SC && { SC: o.SC }), ...(o.TC && { TC: o.TC }), ...(o.KR && { KR: o.KR }) }]));
  await writeFile(lf, JSON.stringify(lm));
  console.log(`${n} cartes reliées, ${zh} avec un prix chinois ; langues ${JSON.stringify(cat.enums?.languages ?? '').slice(0, 200)} ; ${Object.keys(sets).length} extensions`);
} catch (e) { console.log('::warning::Prix par langue non mis à jour : ' + e.message); }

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
  for (const p of products) { const c = lang[p.id]?.c; if (!c) continue; const f = byCode[c.toLowerCase().replace('/', '-')]; if (f) { img[p.id] = [f]; exact++; } }
  console.log(exact + ' images exactes, exemples ' + Object.keys(byCode).filter(k => /[^a-z0-9-]|\d[a-z]/.test(k)).slice(0, 6));
  if (Object.keys(img).length < 300) throw new Error('trop peu d’images reçues');
  await writeFile('data/images.json', JSON.stringify(img));
  console.log(Object.keys(img).length + ' images');
} catch (e) { console.log('::warning::Images non mises à jour : ' + e.message); }

const months = (await readdir('data/h')).filter(f => /^\d{4}-\d\d\.json$/.test(f)).map(f => f.slice(0, 7)).sort();
await writeFile('data/meta.json', JSON.stringify({ catalog: day(pl.createdAt), prices: date, months }));
console.log(`${products.length} cartes, ${guides.length} prix du ${date}`);
