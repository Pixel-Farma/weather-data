// Downloads AEMET's forecasts for every municipality in Spain (two archives)
// and writes one compact JSON per town, plus an index of coordinates.
//
// Usage:  node fetcher/fetch.mjs [--out data] [--only 28079,08019]
//         node fetcher/fetch.mjs --coords     (rebuilds fetcher/coords.json)
//
// The key is read from AEMET_API_KEY, or from a .env file in this project or one folder up.
// If fetcher/locations.json exists (a list of town codes), only those towns are written.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'https://opendata.aemet.es/opendata/api';
const TIMEOUT_MS = 120000;

const args = process.argv.slice(2);
function arg(name) {
  const i = args.indexOf(name);
  return i === -1 ? null : args[i + 1] || '';
}

function loadKey() {
  if (process.env.AEMET_API_KEY) return process.env.AEMET_API_KEY.trim();
  for (const envFile of [join(ROOT, '.env'), join(ROOT, '..', '.env')]) {
    if (!existsSync(envFile)) continue;
    const m = readFileSync(envFile, 'utf8').match(/^\s*AEMET_API_KEY\s*=\s*(.+)\s*$/m);
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  }
  return '';
}

const KEY = loadKey();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- HTTP -----------------------------------------------------------------

async function get(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    return { status: res.status, ok: res.ok, body: Buffer.from(await res.arrayBuffer()) };
  } finally {
    clearTimeout(timer);
  }
}

function decode(buf) {
  // AEMET mixes UTF-8 and Latin-1 depending on the endpoint. Try strict UTF-8 first.
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (e) {
    return new TextDecoder('iso-8859-15').decode(buf);
  }
}

// AEMET answers in two steps: a small envelope, then the data at a short-lived address.
async function aemetOnce(path) {
  const first = await get(`${BASE}${path}?api_key=${encodeURIComponent(KEY)}`);
  if (first.status === 429) {
    const err = new Error('429 too many requests');
    err.wait = 61000;
    throw err;
  }
  let envelope;
  try {
    envelope = JSON.parse(decode(first.body));
  } catch (e) {
    throw new Error(`unreadable answer (HTTP ${first.status})`);
  }
  if (envelope.estado !== 200 || !envelope.datos) {
    const err = new Error(`AEMET ${envelope.estado}: ${envelope.descripcion}`);
    err.fatal = envelope.estado === 401;
    throw err;
  }
  const second = await get(envelope.datos);
  if (!second.ok) throw new Error(`data download HTTP ${second.status}`);
  return second.body;
}

async function aemet(path) {
  const waits = [5000, 20000, 60000, 120000];
  for (let attempt = 0; ; attempt++) {
    try {
      return await aemetOnce(path);
    } catch (e) {
      if (e.fatal || attempt >= waits.length) throw e;
      console.warn(`${path}: ${e.message}; retrying`);
      await sleep(e.wait || waits[attempt]);
    }
  }
}

// Reads a .tar.gz into { townCode: parsedJson }.
function readArchive(buf) {
  const tar = buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf;
  const out = {};
  let o = 0;
  while (o + 512 <= tar.length) {
    const name = tar.toString('utf8', o, o + 100).replace(/\0.*$/, '');
    if (!name) break;
    const size = parseInt(tar.toString('ascii', o + 124, o + 136).replace(/\0/g, '').trim(), 8) || 0;
    const m = /localidad_(?:h_)?(\d{5})\.json$/.exec(name);
    if (m && size) {
      try {
        const parsed = JSON.parse(decode(tar.subarray(o + 512, o + 512 + size)));
        out[m[1]] = parsed.root || parsed;
      } catch (e) {
        /* one unreadable town must not stop the rest */
      }
    }
    o += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

// ---- Normalising ----------------------------------------------------------

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

// The archives come from XML: one item is an object, several are an array,
// and a bare value may stand where a list is expected.
function list(x) {
  if (x === null || x === undefined) return [];
  if (Array.isArray(x)) return x;
  if (typeof x === 'object') return [x];
  return [{ valor: x }];
}
const has = (x) => x && x.valor !== undefined && x.valor !== null && x.valor !== '';

const DAY_ORDER = ['00-24', '12-24', '00-12', '12-18', '06-12', '18-24', '00-06'];

function pickPeriod(items) {
  for (const p of DAY_ORDER) {
    const hit = items.find((x) => (x.periodo || '00-24') === p && has(x));
    if (hit) return hit.valor;
  }
  const any = items.find(has);
  return any ? any.valor : null;
}

function maxOf(items) {
  const whole = items.find((x) => (x.periodo || '00-24') === '00-24' && num(x.valor) !== null);
  if (whole) return num(whole.valor);
  const all = items.map((x) => num(x.valor)).filter((n) => n !== null);
  return all.length ? Math.max(...all) : null;
}

function blocks(items) {
  return items
    .filter((x) => /^\d{4}$/.test(x.periodo || ''))
    .map((x) => ({ from: Number(x.periodo.slice(0, 2)), to: Number(x.periodo.slice(2)), value: num(x.valor) }));
}

// "Palmas de Gran Canaria, Las" -> "Las Palmas de Gran Canaria"; "Alicante/Alacant" -> "Alicante".
export function tidyName(raw) {
  let name = String(raw || '').split('/')[0].trim();
  const m = /^(.*),\s*([^,]+)$/.exec(name);
  if (m) name = m[2] + (/'$/.test(m[2]) ? '' : ' ') + m[1];
  return name;
}

export function normalise(ine, daily, hourly) {
  const out = {
    ine,
    name: tidyName((daily && daily.nombre) || (hourly && hourly.nombre) || ine),
    province: (daily && daily.provincia) || (hourly && hourly.provincia) || '',
    updated: (hourly && hourly.elaborado) || (daily && daily.elaborado) || null,
    days: [],
    hours: [],
  };

  const sun = {};
  const hourDays = list(hourly && hourly.prediccion && hourly.prediccion.dia);
  hourDays.forEach((day, idx) => {
    const date = String(day.fecha).slice(0, 10);
    sun[date] = { sunrise: day.orto || null, sunset: day.ocaso || null };
    const by = (x) => {
      const map = {};
      list(x).forEach((item) => { if (item.periodo !== undefined) map[item.periodo] = item; });
      return map;
    };
    const sky = by(day.estado_cielo);
    const temp = by(day.temperatura);
    const feels = by(day.sens_termica);
    const wind = by(day.viento);
    const own = blocks(list(day.prob_precipitacion));
    const carried = idx > 0 ? blocks(list(hourDays[idx - 1].prob_precipitacion)).filter((b) => b.to < b.from) : [];
    const popAt = (h) => {
      for (const b of own) if (b.from < b.to ? h >= b.from && h < b.to : h >= b.from) return b.value;
      for (const b of carried) if (h < b.to) return b.value;
      return null;
    };

    Object.keys(temp).sort().forEach((hh) => {
      const t = num(temp[hh].valor);
      if (t === null) return;
      out.hours.push({
        t: `${date}T${hh}`,
        temp: t,
        feels: feels[hh] ? num(feels[hh].valor) : null,
        sky: has(sky[hh]) ? String(sky[hh].valor) : null,
        pop: popAt(Number(hh)),
        wind: wind[hh] ? num(wind[hh].velocidad) : null,
      });
    });
  });

  list(daily && daily.prediccion && daily.prediccion.dia).slice(0, 6).forEach((day) => {
    const date = String(day.fecha).slice(0, 10);
    const sky = pickPeriod(list(day.estado_cielo));
    out.days.push({
      date,
      sky: sky ? String(sky) : null,
      max: day.temperatura ? num(day.temperatura.maxima) : null,
      min: day.temperatura ? num(day.temperatura.minima) : null,
      pop: maxOf(list(day.prob_precipitacion)),
      uv: num(day.uv_max),
      sunrise: sun[date] ? sun[date].sunrise : null,
      sunset: sun[date] ? sun[date].sunset : null,
    });
  });
  return out;
}

// ---- Main -----------------------------------------------------------------

const COORDS_FILE = join(ROOT, 'fetcher', 'coords.json');

async function buildCoords() {
  const master = JSON.parse(decode(await aemet('/maestro/municipios')));
  const coords = {};
  master.forEach((m) => {
    const ine = String(m.id || '').replace(/\D/g, '').slice(0, 5);
    const lat = num(m.latitud_dec);
    const lon = num(m.longitud_dec);
    if (ine.length === 5 && lat !== null && lon !== null) coords[ine] = [Number(lat.toFixed(3)), Number(lon.toFixed(3))];
  });
  await writeFile(COORDS_FILE, JSON.stringify(coords));
  console.log(`Wrote coordinates for ${Object.keys(coords).length} towns.`);
}

async function main() {
  if (!KEY) {
    console.error('No AEMET key. Set AEMET_API_KEY or put AEMET_API_KEY=... in a .env file.');
    process.exit(2);
  }
  if (args.includes('--coords')) return buildCoords();

  const outDir = resolve(ROOT, arg('--out') || 'data');
  await mkdir(outDir, { recursive: true });

  let wanted = null;
  const listFile = join(ROOT, 'fetcher', 'locations.json');
  if (existsSync(listFile)) wanted = JSON.parse(await readFile(listFile, 'utf8')).map((x) => String(x.ine || x).padStart(5, '0'));
  if (arg('--only')) wanted = arg('--only').split(',').map((x) => x.trim().padStart(5, '0'));

  const daily = readArchive(await aemet('/prediccion/especifica/municipio/diaria/todos'));
  const hourly = readArchive(await aemet('/prediccion/especifica/municipio/horaria/todos'));
  const codes = Object.keys(daily).filter((c) => !wanted || wanted.includes(c));
  if (!codes.length) throw new Error('AEMET returned no towns; nothing written.');

  const coords = existsSync(COORDS_FILE) ? JSON.parse(await readFile(COORDS_FILE, 'utf8')) : {};
  const index = [];
  let written = 0;
  for (const ine of codes.sort()) {
    const data = normalise(ine, daily[ine], hourly[ine]);
    if (!data.days.length) continue;
    await writeFile(join(outDir, `${ine}.json`), JSON.stringify(data));
    written++;
    if (coords[ine]) index.push([ine, coords[ine][0], coords[ine][1]]);
  }
  await writeFile(join(outDir, 'index.json'), JSON.stringify(index));
  await writeFile(join(outDir, 'status.json'), JSON.stringify({ generated: new Date().toISOString(), towns: written }));
  console.log(`Done: ${written} towns written, ${index.length} with coordinates.`);
  if (wanted) {
    const missing = wanted.filter((c) => !daily[c]);
    if (missing.length) console.warn(`Not found at AEMET: ${missing.join(', ')}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}
