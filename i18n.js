'use strict';
/* Translations. Every text lives in lang-tg.json, lang-ru.json and lang-en.json next to this file.
   - "{name}" in a text is filled from the values given
   - a text can be an object of plural forms: {"one": "...", "few": "...", "many": "...", "other": "..."}
   - at start the three files are compared: a text missing in any language is reported */
const fs = require('fs');
const path = require('path');

const LANGS = ['tg', 'ru', 'en'];
const DEFAULT_LANG = 'tg';
const DICT = {};
for (const l of LANGS) DICT[l] = JSON.parse(fs.readFileSync(path.join(__dirname, 'lang-' + l + '.json'), 'utf8'));

const lookup = (obj, key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
const rules = {};
const pluralOf = (lang, n) => {
  try { rules[lang] = rules[lang] || new Intl.PluralRules(lang === 'tg' ? 'tg' : lang); return rules[lang].select(n); }
  catch (e) { return n === 1 ? 'one' : 'other'; }
};
const fill = (s, vars) => String(s).replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));

const norm = l => (LANGS.includes(l) ? l : DEFAULT_LANG);
const t = (lang, key, vars) => {
  let v = lookup(DICT[norm(lang)], key);
  if (v === undefined) v = lookup(DICT.ru, key);
  if (v === undefined) return key;
  if (v && typeof v === 'object') v = v[pluralOf(norm(lang), +(vars && vars.n) || 0)] || v.other;
  return fill(v, vars);
};

/* every key path that is a text (plural objects count as one text) */
const keysOf = (obj, prefix = '') => {
  const out = [];
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? prefix + '.' + k : k;
    if (v && typeof v === 'object' && !('other' in v)) out.push(...keysOf(v, p));
    else out.push(p);
  }
  return out;
};
const missing = () => {
  const all = new Set(LANGS.flatMap(l => keysOf(DICT[l])));
  const out = [];
  for (const k of all) for (const l of LANGS) if (lookup(DICT[l], k) === undefined || lookup(DICT[l], k) === '') out.push(l + ': ' + k);
  return out;
};

/* the part of the dictionary a page needs, for all languages at once (the page switches language without reloading) */
const section = (...names) => Object.fromEntries(LANGS.map(l => [l, Object.fromEntries(names.map(n => [n, DICT[l][n] || {}]))]));

module.exports = {t, LANGS, DEFAULT_LANG, norm, missing, section, DICT};
