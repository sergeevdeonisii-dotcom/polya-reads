// The three reference sections and their editorial groupings come from the Android edition.
export const sections = [
  { file: 'words', title: 'Слова', groupNames: ['тема', 'темы', 'тем'], names: ['слово', 'слова', 'слов'] },
  { file: 'expressions', title: 'Выражения', groupNames: ['ситуация', 'ситуации', 'ситуаций'], names: ['выражение', 'выражения', 'выражений'] },
  { file: 'phrasal-verbs', title: 'Фразовые глаголы', groupNames: ['группа', 'группы', 'групп'], names: ['фразовый глагол', 'фразовых глагола', 'фразовых глаголов'] }
];

export function key(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
    .replace(/[‘’]/g, "'").replace(/[‐‑]/g, '-').replace(/\s+/gu, ' ').trim();
}

export function quantity(count, [one, few, many]) {
  const last = count % 10, tail = count % 100;
  const unit = last === 1 && tail !== 11 ? one : last >= 2 && last <= 4 && (tail < 12 || tail > 14) ? few : many;
  return count + ' ' + unit;
}

const cache = new Map();
async function table(file) {
  const response = await fetch(new URL('./assets/lexicon/' + file + '.tsv', import.meta.url));
  if (!response.ok) throw Error('Не удалось загрузить базовый словарь');
  return (await response.text()).replace(/^\uFEFF/, '').split(/\r?\n/)
    .filter(line => line && !line.startsWith('#')).map(line => line.split('\t'));
}

export function loadSection(index) {
  if (cache.has(index)) return cache.get(index);
  const file = sections[index].file;
  const load = Promise.all([table(file), table(file + '-groups')]).then(([rows, mapping]) => {
    const entries = rows.map(([term, translation, context = ''], order) => ({
      term: index === 0 && term === 'i' ? 'I' : term, translation, context, order,
      englishKey: key(term), russianKey: key(translation)
    }));
    const lookup = new Map(entries.map(entry => [entry.englishKey, entry]));
    const groups = mapping.map(([id, title, ...members]) => ({
      id, title, entries: members.map(name => lookup.get(key(name))).sort((a, b) => a.order - b.order)
    }));
    return { entries, groups };
  }).catch(error => { cache.delete(index); throw error; });
  cache.set(index, load);
  return load;
}

export function matching(entries, needle) {
  if (!needle) return entries;
  const exact = [], starting = [], other = [];
  for (const entry of entries) {
    const en = entry.englishKey ?? key(entry.term);
    const ru = entry.russianKey ?? key(entry.translation);
    if (en === needle || ru === needle) exact.push(entry);
    else if (en.startsWith(needle) || ru.startsWith(needle)) starting.push(entry);
    else if (en.includes(needle) || ru.includes(needle)) other.push(entry);
  }
  return exact.concat(starting, other);
}
