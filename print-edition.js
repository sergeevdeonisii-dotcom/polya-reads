const numbers = new Intl.NumberFormat('ru');
const plurals = new Intl.PluralRules('ru');
const words = {one: 'слово', few: 'слова', many: 'слов', other: 'слова'};
const pages = {one: 'страница', few: 'страницы', many: 'страниц', other: 'страницы'};

export function pageCountText(count) {
  return Number.isSafeInteger(count) && count > 0
    ? numbers.format(count) + ' ' + pages[plurals.select(count)] : '';
}

export function wordCountText(book) {
  const count = book.wordCount;
  return Number.isSafeInteger(count) && count > 0
    ? numbers.format(count) + ' ' + words[plurals.select(count)] : '';
}

export function printEditionLink(book, compact = false) {
  if (!Number.isSafeInteger(book.printPages) || book.printPages < 1 ||
      !Number.isSafeInteger(book.printFirstPage) || book.printFirstPage < 1 ||
      !/^[a-z0-9_-]{1,39}$/.test(book.id) || book.printPdf !== 'print/' + book.id + '.pdf') {
    return null;
  }
  const url = new URL(book.printPdf, document.baseURI);
  url.hash = 'page=' + book.printFirstPage;
  const link = document.createElement('a');
  link.href = url.href;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = compact ? 'Открыть PDF' : 'Печатное издание PDF · ' + pageCountText(book.printPages);
  link.setAttribute('aria-label', 'Открыть печатное издание «' + book.title + '», ' + numbers.format(book.printPages) + ' стр. текста');
  return link;
}
