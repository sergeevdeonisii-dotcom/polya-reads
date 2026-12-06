// These shelves refer to complete editions in the catalogue. A missing edition
// simply drops out, so an imported or older catalogue still opens normally.
const chosen = [
  'a1-1', 'a2-1', 'b2-1', 'our-keys', 'se-the-secret-garden', 'our-town', 'c1-1',
  'se-the-time-machine', 'our-tram', 'c2-1', 'se-jane-eyre'
];
const journeys = [
  'se-treasure-island', 'our-mysteries', 'our-sounding', 'se-the-hound-of-the-baskervilles',
  'our-trips', 'se-the-thirty-nine-steps', 'our-keys', 'se-the-call-of-the-wild',
  'se-the-time-machine', 'se-the-railway-children', 'our-tram', 'se-the-wonderful-wizard-of-oz',
  'se-the-invisible-man', 'pdf-graded-stories'
];
const shortStories = ['sw-33', 'a1-2', 'sw-369', 'asb-8878', 'sw-218', 'a1-1', 'sw-144', 'lida-0017'];

export function selections(books) {
  const byId = new Map(books.map(b => [b.id, b]));
  const pick = ids => ids.map(id => byId.get(id)).filter(Boolean);
  const starters = books.filter(b => b.level === 'A1' || b.level === 'A2');
  const longOrbit = books.filter(b => b.id.startsWith('long-orbit-'));
  const orbit = longOrbit.length ? longOrbit : [...new Set([
    ...pick(['orbit-apollo13','orbit-three-questions','orbit-starry-messenger','orbit-handbook','orbit-moon-trip','orbit-flatland']),
    ...books.filter(b => b.id.startsWith('orbit-'))
  ])];
  const recent = books.filter(b => b.added && ['A1', 'A2', 'B1'].includes(b.level));
  const latest = recent.reduce((date,b) => b.added > date ? b.added : date, '');
  const arrivals = recent.filter(b=>b.added===latest);
  const byLevel = ['A1','A2','B1'].map(level => arrivals.filter(b=>b.level===level));
  const featured = pick(['dash-a-house-for-mouse','dash-amazing-daisy','gradednet-voa-princess-of-mars',
    'dash-the-best-thing-ever','dash-little-ants-big-plan','elt-voa-leaf','lidanew-0029']);
  const mixed = new Set(featured.filter(b=>arrivals.includes(b)));
  for (let i=0; byLevel.some(group => i<group.length); i++) {
    for (const group of byLevel) if (group[i]) mixed.add(group[i]);
  }
  return [
    {key: 'orbit', title: 'Космос и философия', books: orbit},
    {key: 'new', title: 'Новинки · A1–B1', books: [...mixed]},
    {key: 'editor', title: 'Выбор редакции', books: pick(chosen)},
    {key: 'start', title: 'Для первого чтения', books: [...new Set([...pick(shortStories), ...starters])]},
    {key: 'travel', title: 'Тайны и путешествия', books: pick(journeys)},
    {key: 'original', title: 'Книги из приложения', books: books.filter(b => b.bundled)}
  ].filter(c => c.books.length > 0);
}

const paths = {
  home: 'm3 10 9-7 9 7v9a2 2 0 0 1-2 2h-4v-7H9v7H5a2 2 0 0 1-2-2z',
  search: 'M20 20l-5-5 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
  books: 'M3 4h4v16H3z M9 4h4v16H9z m6 2 4-1 3 14-4 1z',
  dictionary: 'M12 6C9 4 5 4 2.5 5v14c3-1 6.5-1 9.5 1 3-2 6.5-2 9.5-1V5C19 4 15 4 12 6z M12 6v14',
  bookmark: 'M6 3.5h12v17l-6-4-6 4z',
  grid: 'M3.5 3.5h6v6h-6z M14.5 3.5h6v6h-6z M3.5 14.5h6v6h-6z M14.5 14.5h6v6h-6z',
  add: 'M5 3h10l4 4v14H5z M14 3v5h5 M9 14h6 M12 11v6',
  settings: 'M3 7h8m4 0h6M3 17h3m4 0h11 M15 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0 M10 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0',
  chevron: 'm9 5 7 7-7 7', arrow: 'M4 12h15m-6-6 6 6-6 6',
  close: 'M6 6l12 12M18 6 6 18', back: 'M20 12H4m7-7-7 7 7 7'
};

export function shelfIcon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('width','22');
  svg.setAttribute('height','22');
  svg.setAttribute('aria-hidden','true');
  svg.setAttribute('focusable','false');
  svg.setAttribute('fill','none');
  svg.setAttribute('stroke','currentColor');
  svg.setAttribute('stroke-width','1.65');
  svg.setAttribute('stroke-linecap','round');
  svg.setAttribute('stroke-linejoin','round');
  path.setAttribute('d',paths[name]);
  svg.append(path);
  return svg;
}
