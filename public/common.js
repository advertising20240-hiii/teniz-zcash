// Shared page chrome: language, i18n, API helper, demo banner, small DOM helpers. (Adapted from Mör.)
// No innerHTML anywhere: all text goes through textContent.
import { STRINGS, LANGS } from './i18n.js';

const params = new URLSearchParams(location.search);
const saved = (() => { try { return localStorage.getItem('teniz.lang'); } catch { return null; } })();
export let lang = LANGS.includes(params.get('lang')) ? params.get('lang') : LANGS.includes(saved) ? saved : 'kk';
const listeners = new Set();

export function t(key, vars = {}) {
  const s = STRINGS[lang]?.[key] ?? STRINGS.en[key] ?? key;
  return s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? `{${k}}`));
}
export function onLangChange(fn) { listeners.add(fn); }

export function applyI18n(root = document) {
  document.documentElement.lang = lang;
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-aria-label]')) el.setAttribute('aria-label', t(el.dataset.i18nAriaLabel));
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder));
  for (const b of document.querySelectorAll('[data-set-lang]')) b.setAttribute('aria-pressed', String(b.dataset.setLang === lang));
  for (const a of document.querySelectorAll('a[data-keep-lang]')) {
    const u = new URL(a.getAttribute('href'), location.href);
    u.searchParams.set('lang', lang);
    a.href = u.pathname + u.search + u.hash;
  }
  const title = document.querySelector('meta[name="teniz-title"]');
  if (title) document.title = `${t(title.content)} · Teñiz`;
}

export function setLang(l) {
  if (!LANGS.includes(l) || l === lang) return;
  lang = l;
  try { localStorage.setItem('teniz.lang', l); } catch { /* private mode */ }
  const u = new URL(location.href);
  u.searchParams.set('lang', l);
  history.replaceState(null, '', u);
  applyI18n();
  for (const fn of listeners) fn(l);
}

export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) e.append(c);
  return e;
}
const SVGNS = 'http://www.w3.org/2000/svg';
export function svg(tag, attrs = {}, ...children) {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
  for (const c of children.flat()) if (c != null) e.append(c);
  return e;
}

export class ApiError extends Error {
  constructor(status, body) { super(body?.error || `HTTP ${status}`); this.status = status; this.body = body; }
}

export async function api(path, { method = 'GET', body, token, signal } = {}) {
  let res;
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal });
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    throw new ApiError(0, { error: t('err.network') });
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json);
  return json;
}

export function errorText(e) {
  if (e?.status === 0) return t('err.network');
  if (e?.status === 429) return t('err.rate');
  return t('err.generic', { msg: e?.message ?? String(e) });
}

const pad = (n) => String(n).padStart(2, '0');
/** Language-neutral local time with its UTC offset. */
export function fmtTime(unixSeconds) {
  if (!unixSeconds) return '—';
  const d = new Date(unixSeconds * 1000);
  const off = -d.getTimezoneOffset();
  const tz = `UTC${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} (${tz})`;
}
export const shortHex = (h, n = 10) => (h ? `${h.slice(0, n)}…${h.slice(-4)}` : '—');

/** Column letters follow the language: А–Л without З (it reads like 3) in Kazakh and Russian, A–J in English. */
export const COLS = { kk: 'АБВГДЕЖИКЛ', ru: 'АБВГДЕЖИКЛ', en: 'ABCDEFGHIJ' };
export const coord = (x, y) => `${COLS[lang][x]}${y + 1}`;

export async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    const prev = button.textContent;
    button.textContent = t('copied');
    setTimeout(() => { button.textContent = prev; }, 1500);
  } catch { /* clipboard unavailable: text stays selectable */ }
}

export function download(filename, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2) + '\n'], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: filename });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

/** Wires the header, language switch and demo banner. Resolves with /api/config (or null). */
export async function initChrome(page) {
  for (const b of document.querySelectorAll('[data-set-lang]')) b.addEventListener('click', () => setLang(b.dataset.setLang));
  for (const a of document.querySelectorAll('[data-nav]')) if (a.dataset.nav === page) a.setAttribute('aria-current', 'page');
  applyI18n();
  let cfg = null;
  try { cfg = await api('/api/config'); } catch { /* verify page still works offline */ }
  const banner = document.getElementById('demo-banner');
  if (cfg?.simulated && banner) banner.hidden = false;
  return cfg;
}

// Seats held by this browser: capability token and, until the game ends, the secret board.
const SEATS = 'teniz.seats.v1';
export const seats = {
  all() { try { return JSON.parse(localStorage.getItem(SEATS) || '{}'); } catch { return {}; } },
  get(id) { return seats.all()[id] ?? null; },
  put(id, rec) {
    const all = seats.all();
    all[id] = { ...(all[id] ?? {}), ...rec, savedAt: Date.now() };
    // Keep the 30 most recent seats.
    const keep = Object.entries(all).sort((a, b) => b[1].savedAt - a[1].savedAt).slice(0, 30);
    localStorage.setItem(SEATS, JSON.stringify(Object.fromEntries(keep)));
  },
  /** After the game the board is public anyway; drop the salts from this device. */
  forgetBoard(id) {
    const all = seats.all();
    if (all[id]) { delete all[id].occupancy; delete all[id].salts; localStorage.setItem(SEATS, JSON.stringify(all)); }
  },
};
