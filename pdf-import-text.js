// Recover paragraphs from the printed baselines and gutters. All processing
// stays on the device, including the optional recognition of scanned pages.
const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] || 0;
};
const printedPageNumber = /^(?:(?:page|стр(?:аница)?\.?)\s*)?[-–—]?\s*\d+(?:\s*(?:\/|of|из)\s*\d+)?\s*[-–—]?$/iu;
const chapterHeading = /^(?:chapter|part|book|глава|часть)\s+(?:\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b(?:\s*[-.:–—]\s*.*)?$/iu;

function cleanText(text) {
  return text.normalize('NFC').replace(/[ﬀ-ﬆ]/gu, c => c.normalize('NFKC'))
    .replace(/[\u0000-\u0008\u000b-\u001f\u200b\ufeff]/gu, '').replace(/\s+/gu, ' ');
}

function textRows(items, viewport) {
  let vertical = 0, characters = 0;
  const runs = [];
  for (const item of items) {
    if (!item.str?.trim()) continue;
    const text = cleanText(item.str);
    if (!text.trim()) continue;
    characters += text.length;
    const [a, b, , , x, y] = item.transform;
    const matrix = viewport.transform;
    const ax = matrix[0] * a + matrix[2] * b, ay = matrix[1] * a + matrix[3] * b;
    if (item.dir === 'ttb' || Math.abs(ay) > Math.abs(ax) * .3) {
      vertical += text.length;
      continue;
    }
    const [left, baseline] = viewport.convertToViewportPoint(x, y);
    const width = Math.abs(item.width * viewport.scale);
    runs.push({text, left: ax >= 0 ? left : left - width, right: ax >= 0 ? left + width : left,
      y:baseline, size:Math.max(1, item.height * viewport.scale || Math.hypot(ax, ay)), rtl:item.dir === 'rtl'});
  }
  const size = median(runs.map(run => run.size)) || 12;
  const rows = [];
  for (const run of runs.sort((a, b) => a.y - b.y || a.left - b.left)) {
    let row = rows.at(-1);
    if (!row || run.y - row.y > Math.min(size, run.size) * .35) {
      row = {y:run.y,runs:[]};
      rows.push(row);
    }
    row.runs.push(run);
  }
  const lines = [];
  let crowded = 0;
  for (const row of rows) {
    const groups = [];
    for (const run of row.runs.sort((a, b) => a.left - b.left)) {
      let group = groups.at(-1);
      if (!group || run.left - group.right > Math.max(1.7 * size, .025 * viewport.width)) {
        group = {left:run.left, right:run.right, runs:[]};
        groups.push(group);
      }
      const last = group.runs.at(-1);
      if (last && last.text === run.text && Math.abs(run.left - last.left) < size * .15) continue;
      group.runs.push(run);
      group.right = Math.max(group.right, run.right);
    }
    if (groups.length >= 3) crowded++;
    for (const group of groups) {
      const rtl = group.runs.filter(run => run.rtl).length > group.runs.length / 2;
      const ordered = rtl ? group.runs.reverse() : group.runs;
      let text = '', last;
      for (const run of ordered) {
        const gap = last && (rtl ? last.left - run.right : run.left - last.right);
        if (last && gap > Math.min(last.size, run.size) * .12 && !/[\s(“‘]$/u.test(text) &&
            !/^[\s.,;:!?%)”’]/u.test(run.text)) text += ' ';
        text += run.text;
        last = run;
      }
      lines.push({text:cleanText(text).trim(), y:row.y, left:group.left, right:group.right,
        size:median(ordered.map(run => run.size)), rtl});
    }
  }
  return {lines, size, complex: vertical > 0 || (crowded >= 3 && crowded > .27 * rows.length), characters,
    width:viewport.width, height:viewport.height};
}

function marginKey(line, page) {
  let side;
  if (line.y < page.height * .11) side = 'top';
  else if (line.y > page.height * .88) side = 'bottom';
  if (!side || line.text.length > 110) return '';
  return side + ':' + Math.round(40 * line.y / page.height) + ':' +
    line.text.toLowerCase().replace(/\d+/gu, '#');
}

// Find a gutter only when both columns occupy the same vertical band. A
// centred chapter heading or a paragraph indent alone cannot form a column.
function columns(lines, page) {
  if (lines.length < 6) return [lines];
  let best, bestScore = -Infinity;
  for (let i = 12; i <= 28; i++) {
    const x = i * page.width / 40;
    const left = lines.filter(line => line.right <= x - page.size * .3);
    const right = lines.filter(line => line.left >= x + page.size * .3);
    if (left.length < 3 || right.length < 3) continue;
    const spanning = lines.length - left.length - right.length;
    const overlap = Math.min(left.at(-1).y, right.at(-1).y) - Math.max(left[0].y, right[0].y);
    if (overlap < page.size * 1.8 || spanning > Math.max(2, lines.length / 7)) continue;
    const score = Math.min(left.length, right.length) - spanning * 3 +
      Math.min(1, (Math.min(...right.map(line => line.left)) - Math.max(...left.map(line => line.right))) / page.width);
    if (score > bestScore) { best = x; bestScore = score; }
  }
  if (!best) return [lines];
  const bands = [];
  let left = [], right = [];
  const flush = () => {
    const rtl = left.concat(right).filter(line => line.rtl).length > (left.length + right.length) * .5;
    for (const band of rtl ? [right, left] : [left, right]) if (band.length) bands.push(band);
    left = []; right = [];
  };
  for (const line of lines) {
    if (line.right <= best - page.size * .3) left.push(line);
    else if (line.left >= best + page.size * .3) right.push(line);
    else { flush(); bands.push([line]); }
  }
  flush();
  return bands;
}

function joinWrapped(previous, next, seen) {
  if (previous.endsWith('\u00ad')) return previous.slice(0, -1) + next;
  const before = previous.match(/([\p{L}]+(?:[-‐‑][\p{L}]+)*)([-‐‑])$/u);
  const after = next.match(/^([\p{Ll}][\p{L}]*)/u);
  if (before && after) {
    const first = before[1].toLowerCase(), second = after[1].toLowerCase();
    const compound = before[2] === '‑' || seen.has(first + '-' + second) ||
      (!seen.has(first + second) && (/[-‐‑]/u.test(first) || /^(?:well|self|ex|non|half|part|full|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)$/u.test(first)));
    return (compound ? previous : previous.slice(0, -1)) + next;
  }
  return previous + ' ' + next;
}

function makeStories(pages, title, bookmarks) {
  const repeats = new Map(), seen = new Set();
  for (const page of pages) {
    if (!page.lines) continue;
    const here = new Set();
    for (const line of page.lines) {
      const key = marginKey(line, page);
      if (key) here.add(key);
      for (const word of line.text.toLowerCase().match(/[\p{L}]+(?:[-‐‑][\p{L}]+)*/gu) || []) seen.add(word);
    }
    for (const key of here) repeats.set(key, (repeats.get(key) || 0) + 1);
  }
  const stories = [];
  let story = {title, paragraphs:[]}, previous, fresh = true, headingPage;
  for (const page of pages) {
    if (page.originalPage) {
      if (story.paragraphs.length || !fresh) stories.push(story);
      stories.push({title:'Страница ' + page.originalPage + ' в исходном PDF', paragraphs:[], originalPage:page.originalPage});
      story = {title:'', paragraphs:[]};
      fresh = true; previous = null;
      continue;
    }
    if (page.recognized) {
      story.paragraphs.push(...page.recognized);
      previous = null;
      continue;
    }
    const filtered = page.lines.filter(line => {
      const key = marginKey(line, page);
      const count = repeats.get(key) || 0;
      const repeatedMargin = count >= Math.max(2, Math.ceil(pages.length * .32)) ||
        (count >= 2 && line.size < .85 * page.size);
      return !key || chapterHeading.test(line.text) || (!printedPageNumber.test(line.text) && !repeatedMargin);
    });
    for (const band of columns(filtered, page)) {
      const gaps = band.slice(1).map((line, i) => line.y - band[i].y).filter(gap => gap >= .75 * page.size && gap < 2 * page.size);
      const leading = median(gaps) || page.size * 1.24;
      const ordinaryLeft = median(band.map(line => line.left));
      const bandRight = band.reduce((max, line) => Math.max(max, line.right), 0);
      let lastInBand = null;
      for (const line of band) {
        const heading = line.text.length < 125 && (bookmarks.has(line.text.toLowerCase()) ||
          chapterHeading.test(line.text) || line.size > page.size * 1.23);
        if (heading) {
          if (!fresh && !story.paragraphs.length && headingPage === page) {
            if (story.title !== line.text) story.title += (chapterHeading.test(story.title) ? ' · ' : ' ') + line.text;
          } else {
            if (story.paragraphs.length || !fresh) stories.push(story);
            story = {title:line.text, paragraphs:[]};
          }
          fresh = false; headingPage = page;
          previous = null; lastInBand = null;
          continue;
        }
        const indented = lastInBand && !line.rtl && line.left > ordinaryLeft + .7 * page.size && line.left - lastInBand.left > .65 * page.size;
        const ended = previous && /[.!?…][)”’"']?$/u.test(previous.text);
        const newParagraph = !previous || !story.paragraphs.length || indented ||
          /^(?:[•▪]|\d+[.)])\s+/u.test(line.text) ||
          (lastInBand ? (line.y - lastInBand.y > 1.55 * leading ||
            (ended && bandRight - lastInBand.right > Math.max(4 * page.size, .14 * (bandRight - ordinaryLeft)))) : ended);
        if (newParagraph) story.paragraphs.push(line.text);
        else story.paragraphs[story.paragraphs.length - 1] = joinWrapped(story.paragraphs.at(-1), line.text, seen);
        fresh = false;
        previous = line; lastInBand = line;
      }
    }
  }
  if (story.paragraphs.length || !fresh) stories.push(story);
  for (const chapter of stories) {
    chapter.title = chapter.title.replace(/\u00ad/gu, '');
    chapter.paragraphs = chapter.paragraphs.map(p => p.replace(/\u00ad/gu, ''));
  }
  return stories;
}

async function hasArtwork(page, pdfjs) {
  const {fnArray,argsArray} = await page.getOperatorList();
  const [x0, y0, x1, y1] = page.view;
  const pageArea = Math.abs((x1 - x0) * (y1 - y0));
  const names = ['paintImageXObject','paintInlineImageXObject','paintImageXObjectRepeat','paintInlineImageXObjectGroup',
    'paintImageMaskXObject','paintImageMaskXObjectGroup','paintImageMaskXObjectRepeat'];
  const imageOps = new Set(names.map(name => pdfjs.OPS[name]).filter(Number.isInteger));
  let scale = 1, imageArea = 0, paths = 0;
  const stack = [];
  const areaScale = ([a,b,c,d]) => Math.abs(a * d - b * c);
  for (let i = 0; i < fnArray.length; i++) {
    const op = fnArray[i], args = argsArray[i];
    if (op === pdfjs.OPS.save || op === pdfjs.OPS.paintFormXObjectBegin) {
      stack.push(scale);
      if (op === pdfjs.OPS.paintFormXObjectBegin && args?.[0]) scale *= areaScale(args[0]);
    } else if (op === pdfjs.OPS.restore || op === pdfjs.OPS.paintFormXObjectEnd) scale = stack.pop() ?? 1;
    else if (op === pdfjs.OPS.transform) scale *= areaScale(args);
    else if (imageOps.has(op)) {
      // Scanners generally paint one page-sized image, sometimes in strips.
      // Small logo or icon artwork does not warrant replacing good text by OCR.
      imageArea += scale;
      if (imageArea > .18 * pageArea) return true;
    } else if (op === pdfjs.OPS.constructPath) paths++;
  }
  return paths >= 5;
}

async function extractPage(page, pdfjs, {signal,recognizePage}) {
  const viewport = page.getViewport({scale:1});
  const content = await page.getTextContent();
  const rows = textRows(content.items, viewport);
  const body = rows.lines.filter(line => !(marginKey(line, rows) && printedPageNumber.test(line.text)));
  const chars = body.map(line => line.text).join(' ');
  const corrupt = chars.includes('�') || /[\uE000-\uF8FF]/u.test(chars);
  // A text caption or instructions above a scanned figure form a text
  // layer too. Check large empty bands for artwork even if the caption
  // has plenty of words. Normal dense prose avoids an operator-list pass.
  const baselines = [0, ...body.map(line => line.y), rows.height];
  const sparse = chars.length < 100 || baselines.some((y, i) => i && y - baselines[i-1] > .37 * rows.height) ||
    (body.length > 0 && Math.max(...body.map(line => line.right)) - Math.min(...body.map(line => line.left)) < .42 * rows.width);
  const needsRecognition = corrupt || (sparse && await hasArtwork(page, pdfjs));
  if (needsRecognition) {
    if (!recognizePage) return {originalPage:page.pageNumber,reason:'ocr-unavailable'};
    let result;
    try { result = await recognizePage(page, {signal,pageNumber:page.pageNumber}); }
    catch (error) {
      signal?.throwIfAborted();
      if (error?.name === 'AbortError') throw error;
      return {originalPage:page.pageNumber,reason:'ocr-unavailable'};
    }
    const paragraphs = (result || []).map(p => cleanText(p).trim()).filter(Boolean);
    if (!paragraphs.length) return {originalPage:page.pageNumber,reason:'image'};
    // On a partially scanned page recognition must also include its
    // known native text. Never claim a successful conversion if the
    // new transcription silently discarded a readable passage.
    if (!corrupt && chars.length >= 50) {
      const words = chars.toLowerCase().match(/[\p{L}]{3,}/gu) || [];
      const recognized = new Set(paragraphs.join(' ').toLowerCase().match(/[\p{L}]{3,}/gu) || []);
      if (words.length >= 8 && words.filter(word => recognized.has(word)).length < words.length * .7)
        return {originalPage:page.pageNumber,reason:'mixed'};
    }
    return {recognized:paragraphs};
  }
  return rows.complex ? {originalPage:page.pageNumber,reason:'layout'} : rows;
}

export async function convertPdfToText(file, {title, onProgress, signal, recognizePage, requestPassword} = {}) {
  signal?.throwIfAborted();
  const assets = new URL('./assets/pdfjs/', document.baseURI);
  const pdfjs = await import(new URL('pdf.mjs', assets).href);
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.mjs', assets).href;
  const url = URL.createObjectURL(file);
  let task, rejectOpen;
  const abort = () => {
    rejectOpen?.(signal.reason);
    task?.destroy().catch(() => {});
  };
  try {
    signal?.throwIfAborted();
    task = pdfjs.getDocument({url, cMapUrl:new URL('cmaps/', assets).href, cMapPacked:true,
      standardFontDataUrl:new URL('standard_fonts/', assets).href, wasmUrl:new URL('wasm/', assets).href,
      iccUrl:new URL('iccs/', assets).href, isEvalSupported:false, enableXfa:false, useWorkerFetch:false});
    const opening = new Promise((resolve, reject) => {
      rejectOpen = reject;
      if (requestPassword) task.onPassword = async (provide, reason) => {
        try {
          const password = await requestPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD);
          signal?.throwIfAborted();
          if (typeof password !== 'string') {
            const declined = Error('Для открытия этого PDF нужен пароль.');
            declined.name = 'PasswordException';
            throw declined;
          }
          provide(password);
        } catch (error) {
          reject(error);
          provide(error instanceof Error ? error : Error(String(error)));
        }
      };
      task.promise.then(resolve, reject);
    });
    signal?.addEventListener('abort', abort, {once:true});
    const pdf = await opening, pageCount = pdf.numPages;
    rejectOpen = null;
    const pages = [];
    let ocrPages = 0;
    onProgress?.(0, pageCount);
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      signal?.throwIfAborted();
      const page = await pdf.getPage(pageNumber);
      try {
        const result = await extractPage(page, pdfjs, {signal,recognizePage});
        pages.push(result);
        if (result.recognized) ocrPages++;
      } catch (error) {
        signal?.throwIfAborted();
        if (error?.name === 'AbortError') throw error;
        pages.push({originalPage:pageNumber, reason:'layout'});
      } finally { page.cleanup(); }
      onProgress?.(pageNumber, pageCount);
    }
    signal?.throwIfAborted();
    const bookmarks = new Set();
    const outline = await pdf.getOutline().catch(() => null);
    const entries = [...(outline || [])];
    while (entries.length) {
      const {title,items} = entries.pop();
      if (title) bookmarks.add(cleanText(title).trim().toLowerCase());
      if (items) entries.push(...items);
    }
    const stories = makeStories(pages, title || file.name?.replace(/\.pdf$/iu, '') || 'PDF', bookmarks);
    const originals = pages.filter(p => p.originalPage);
    const ocrUnavailablePages = originals.filter(p => p.reason === 'ocr-unavailable').length;
    if (stories.some(story => !story.originalPage && (story.title || story.paragraphs.length)))
      return {stories,pageCount,ocrPages,originalPages:originals.length,ocrUnavailablePages};
    const reason = ocrUnavailablePages ? 'ocr-unavailable' : originals[0]?.reason || 'image';
    return {stories:null,pageCount,reason};
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.name === 'PasswordException') {
      const password = Error('Для открытия этого PDF нужен пароль.');
      password.name = 'PasswordException';
      throw password;
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    try { await task?.destroy(); } finally { URL.revokeObjectURL(url); }
  }
}
