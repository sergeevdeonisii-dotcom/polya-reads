import { irregularGroups, verbGroups, separable } from './word-forms.js?app=02d6d3f7766ae2a8';
import { inferTranslation } from './translation-engine.js?app=02d6d3f7766ae2a8';

const assets = new URL('./assets/', import.meta.url);
const nounMarkers = new Set('a an the my your his her its our their this that'.split(' '));
const objectPronouns = new Set('me us him her it you them someone somebody something sb sth'.split(' '));
const irregular = new Map();
const verbs = new Map();
for (const group of irregularGroups) {
  const [base, ...forms] = group.split(' ');
  for (const form of forms) irregular.set(form, base);
}
for (const group of verbGroups) {
  const [base, ...forms] = group.split(' ');
  verbs.set(base, forms);
}
const buckets = new Map();
let school;

function keyFor(text, keepHyphen = false) {
  return String(text).normalize('NFKC').toLowerCase()
    .replace(/[’‘]/g, "'").replace(/[‐‑]/g, '-')
    .replace(/\u00ad[ \t]*(?:\r\n|\r|\n)?[ \t]*/g, '')
    .replace(/-[ \t]*[\r\n]+[ \t]*/g, keepHyphen ? '-' : '')
    .replace(/\s+/g, ' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

async function loadTable(name) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 20000);
  try {
    const response = await fetch(new URL(name, assets), { signal: abort.signal });
    if (!response.ok) throw new Error();
    const entries = new Map();
    for (const line of (await response.text()).split(/\r?\n/)) {
      const [term, translation] = line.split('\t', 2);
      if (term && translation) entries.set(term, translation);
    }
    if (!entries.size) throw new Error();
    return entries;
  } catch {
    throw new Error('Не удалось загрузить словарь. Проверь подключение и повтори попытку.');
  } finally {
    clearTimeout(timer);
  }
}

function schoolDictionary() {
  if (!school) {
    school = Promise.all(['gloss/school.tsv', 'gloss/exam-phrases.tsv', 'lexicon/words.tsv',
      'lexicon/expressions.tsv', 'lexicon/phrasal-verbs.tsv'].map(loadTable)).then(([words, exam, ...daily]) => {
      const phrases = new Map();
      for (const [k, v] of words) if (k.includes(' ')) phrases.set(k, v);
      for (const [k, v] of exam) phrases.set(k, v);
      for (const group of daily) {
        for (const [term, value] of group) {
          const k = keyFor(term);
          if (!words.has(k)) words.set(k, value);
          if (k.includes(' ') && !phrases.has(k)) phrases.set(k, value);
        }
      }
      for (const [phrase, value] of [...phrases]) {
        const space = phrase.indexOf(' ');
        const forms = verbs.get(phrase.slice(0, space));
        if (!forms) continue;
        const infinitive = 'to ' + phrase;
        if (!phrases.has(infinitive)) phrases.set(infinitive, value);
        for (const form of forms) {
          const inflected = form + phrase.slice(space);
          if (!phrases.has(inflected)) phrases.set(inflected, value);
        }
      }
      return { words, phrases };
    }).catch(error => { school = undefined; throw error; });
  }
  return school;
}

async function wiki(key) {
  // The Android TSV buckets use String.hashCode over UTF-16 code units.
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (Math.imul(hash, 31) + key.charCodeAt(i)) | 0;
  const bucket = hash & 63;
  let loading = buckets.get(bucket);
  if (!loading) {
    loading = loadTable('gloss/wikdict/' + bucket.toString(16).padStart(2, '0') + '.tsv').catch(error => {
      if (buckets.get(bucket) === loading) buckets.delete(bucket);
      throw error;
    });
  }
  buckets.delete(bucket);
  buckets.set(bucket, loading);
  if (buckets.size > 12) buckets.delete(buckets.keys().next().value);
  return (await loading).get(key);
}

function baseForms(word) {
  const result = new Set();
  if (word.endsWith("'s")) result.add(word.slice(0, -2));
  if (irregular.has(word)) result.add(irregular.get(word));
  if (word.length > 3 && /i(?:es|ed)$/.test(word)) result.add(word.slice(0, -3) + 'y');
  if (word.length > 4 && word.endsWith('ves')) {
    result.add(word.slice(0, -3) + 'f');
    result.add(word.slice(0, -3) + 'fe');
  }
  if (word.length > 3 && /(?:ss|ch|sh|x|z|o)es$/.test(word)) result.add(word.slice(0, -2));
  if (word.length > 2 && word.endsWith('s') && !word.endsWith('ss')) result.add(word.slice(0, -1));
  const ending = word.endsWith('ing') ? 3 : word.endsWith('ed') ? 2 : 0;
  if (ending && word.length >= ending + 2) {
    const stem = word.slice(0, -ending);
    if (stem.at(-1) === stem.at(-2)) {
      result.add(stem);
      result.add(stem.slice(0, -1));
    }
    if (ending === 3 && stem.endsWith('y')) result.add(stem.slice(0, -1) + 'ie');
    result.add(stem + 'e');
    result.add(stem);
  }
  result.delete(word);
  return [...result];
}

function separated(key, dict) {
  const parts = key.split(' ');
  if (!(parts.length === 3 && objectPronouns.has(parts[1])) &&
      !(parts.length === 4 && nounMarkers.has(parts[1]))) return;
  for (const head of [parts[0], ...baseForms(parts[0])]) {
    const phrase = head + ' ' + parts.at(-1);
    if (separable.has(phrase) && dict.has(phrase)) return dict.get(phrase);
  }
}

async function lookup(key) {
  const { words, phrases } = await schoolDictionary();
  if (key.includes(' ')) {
    const whole = phrases.get(key) || separated(key, phrases);
    if (whole) return whole;
  }
  if (words.has(key)) return words.get(key);
  if (irregular.has(key) && words.has(irregular.get(key))) return words.get(irregular.get(key));
  const exact = await wiki(key);
  if (exact) return exact;
  const [first, ...rest] = key.split(' ');
  for (const form of baseForms(first)) {
    const candidate = [form, ...rest].join(' ');
    const hint = words.get(candidate) || await wiki(candidate);
    if (hint) return hint;
  }
}

export async function translateWord(text) {
  const key = keyFor(text ?? '');
  if (!key || key.length > 140) throw new Error('Выдели слово или короткое выражение.');
  const hint = await lookup(key);
  if (hint) return hint;
  throw new Error('Слово не найдено в словаре. Можно вписать свой перевод.');
}

export async function translatePhrase(text) {
  const source = String(text ?? '').trim();
  if (!source || source.length > 4000) throw new Error('Выдели фразу длиной до 4000 символов.');
  const key = keyFor(source, true);
  if (!key || !/[a-z]/i.test(key)) throw new Error('Выдели текст на английском.');
  if (key.length <= 240) {
    // Phrase hints describe the entire selection. A recognised fragment inside
    // a sentence must not replace the translation of the full sentence.
    const candidates = new Set([key, keyFor(source)]);
    try {
      const { phrases } = await schoolDictionary();
      for (const candidate of candidates) {
        const hint = candidate.includes(' ')
          ? phrases.get(candidate) || await wiki(candidate)
          : await lookup(candidate);
        if (hint) return hint;
      }
    } catch { /* The independent model can still work if a TSV request failed. */ }
  }
  return inferTranslation(source.replace(/\u00ad[ \t]*(?:\r\n|\r|\n)?[ \t]*/g, '').replace(/-\s*[\r\n]+\s*/g, '').replace(/\s+/g, ' '));
}
