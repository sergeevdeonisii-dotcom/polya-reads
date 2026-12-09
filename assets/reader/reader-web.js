'use strict';

const params = new URLSearchParams(location.search);
const mobileEdition = params.get('mobile') === '1';
// Saved selections in the first phone edition use the original 610-point line spacing.
// The revised 545-point page retains those offsets while drawing at its actual positions.
const originalStoryOffsets = params.get('originalStoryOffsets') === '1';
const token = params.get('doc');
const stage = document.getElementById('stage');
function updateGestureArea() {
  stage.classList.toggle('fitGestures', (window.visualViewport?.scale || 1) <= 1.01);
}
window.visualViewport?.addEventListener('resize', updateGestureArea);
updateGestureArea();
const statusLine = document.getElementById('status');
const saveButton = document.getElementById('saveSelection');
const translateButton = document.getElementById('translateSelection');
const annotateButton = document.getElementById('annotateSelection');
const copyButton = document.getElementById('copySelection');
const selectionActions = document.getElementById('selectionActions');
const translationBubble = document.getElementById('wordTranslation');
let wordRequestId = 0, translationAnchor = null, translationTimer = 0;
const fitButton = document.createElement('button');
fitButton.type = 'button';
fitButton.id = 'fitPage';
fitButton.textContent = 'Вся страница';
fitButton.hidden = true;
document.body.appendChild(fitButton);
fitButton.addEventListener('click', () => {
  const scale = window.visualViewport?.scale || 1;
  if (scale > 1) bridge('fitPage', scale);
});
// The PDF follows pinch zoom, while its selection controls keep their touch size.
if (window.visualViewport) {
  const viewport = window.visualViewport;
  const placeSelectionActions = () => {
    const scale = viewport.scale || 1;
    selectionActions.style.left = (viewport.offsetLeft + viewport.width - 6 / scale) + 'px';
    selectionActions.style.setProperty('--actions-bottom', (viewport.offsetTop + viewport.height - 8 / scale) + 'px');
    selectionActions.style.setProperty('--actions-top', (viewport.offsetTop + 6 / scale) + 'px');
    selectionActions.style.setProperty('--actions-scale', 1 / scale);
    fitButton.hidden = scale <= 1.02 || typeof window.ReaderBridge?.fitPage !== 'function';
    if (!fitButton.hidden) {
      fitButton.style.left = (viewport.offsetLeft + viewport.width - 8 / scale) + 'px';
      fitButton.style.top = (viewport.offsetTop + 8 / scale) + 'px';
      fitButton.style.transform = 'scale(' + (1 / scale) + ') translateX(-100%)';
    }
  };
  selectionActions.classList.add('viewportAnchored');
  viewport.addEventListener('resize', placeSelectionActions);
  viewport.addEventListener('scroll', placeSelectionActions);
  placeSelectionActions();
}
const scanNote = document.getElementById('scanNote');
const passwordForm = document.getElementById('passwordForm');
const passwordField = document.getElementById('password');
let pdfjs, book, opening, unlock, view;
let preparedJob = null, turn = null, lastSelection = null, preloadTimer = 0;
let lastDirection = 1;
let desiredPage = Math.max(1, Number.parseInt(params.get('page'), 10) || 1);
let generation = 0;
let widthAtRender = 0, heightAtRender = 0;
const inkCache = new Map();
const palette = { yellow: '#f7d45b', green: '#8ed4a4', blue: '#87c2f3', pink: '#f2a5bd', purple: '#b7a1e6' };
const wordPattern = /[\p{L}\p{M}\p{N}]+(?:['’\u2010\u2011-][\p{L}\p{M}\p{N}]+)*/gu;
const phraseLimit = 4000;
let readerTool = 'read', toolColor = 'yellow', finishedMark = null, paintDrag = null;
let contacts = 0, mouseSelecting = false;
let gesture = null;
let blockTapUntil = 0;
let resizeTimer = 0;
const warmPaper = [251, 250, 245];
const whitePaper = [255, 255, 255];
let toneProbe = null, surroundingColor = '';
const touchRanges = new ReaderRangeHandles(stage, selectionActions, {
  page: () => view,
  word: (x, y) => !turn && view?.number === desiredPage && hitWord(x, y, false),
  paint: (start, end, destination) => paintOffsets(start, end, destination, null),
  started: () => {
    dismissWordTranslation();
    gesture = paintDrag = finishedMark = lastSelection = null;
    blockTapUntil = Date.now() + 650;
    window.getSelection()?.removeAllRanges();
  },
  dismissTap: () => { blockTapUntil = Date.now() + 450; }
});

function bridge(name, ...args) {
  const native = window.ReaderBridge;
  if (native && typeof native[name] === 'function') native[name](token, ...args);
}

function tell(message) {
  statusLine.textContent = message;
  statusLine.hidden = !message;
}

function showFailure(message, cause) {
  if (window.polyaPdfPage?.closed) return;
  console.warn(message, cause && cause.message);
  tell(message);
  bridge('onError', message, cause?.status);
}

function clearSelection() {
  touchRanges.clear();
  finishedMark = null;
  paintDrag = null;
  const selection = window.getSelection();
  if (selection) selection.removeAllRanges();
  selectionActions.hidden = true;
  lastSelection = null;
  if (view) { view.focus.replaceChildren(); view.focus.classList.remove('paintPreview'); }
}

function dispose(state) {
  if (!state) return;
  discardTurnImage(state);
  state.detail?.dispose();
  state.renderTask?.cancel();
  state.textLayer?.cancel();
  state.paper.remove();
  if (state.texture && state.texture !== state.canvas) state.texture.width = state.texture.height = 0;
  if (state.page !== view?.page) state.page.cleanup();
  state.canvas.width = state.canvas.height = 0;
}

function layerElement(className) {
  const element = document.createElement('div');
  element.className = className;
  return element;
}

function pageArea() {
  // The host allocates this region after system bars, its top inset and tools.
  // Its layout dimensions stay fixed while the user pinches the visual viewport.
  const width = Math.max(1, stage.clientWidth);
  const height = Math.max(1, stage.clientHeight);
  // The phone editions share the centered reading area of the 300 × 536 pt novels.
  return { width, height: mobileEdition ? Math.min(height, Math.ceil(width * 536 / 300)) : height };
}

function fitDuringResize(state, area) {
  if (!state?.viewport) return;
  const scale = Math.min(area.width / state.viewport.width, area.height / state.viewport.height);
  state.paper.style.setProperty('--interim-fit', scale);
}

function normalSpace(text) {
  return text.replace(/\s+/gu, ' ').trim();
}

function paperTone(canvas) {
  // Only extend light, uniform paper into the margins. An image or a dark
  // full-bleed page stays exactly as rendered and gets a neutral white surround.
  try {
    if (!toneProbe) {
      const sample = document.createElement('canvas');
      sample.width = sample.height = 40;
      toneProbe = sample.getContext('2d', {alpha:false, willReadFrequently:true});
    }
    toneProbe.imageSmoothingEnabled = false;
    toneProbe.drawImage(canvas, 0, 0, 40, 40);
    const bytes = toneProbe.getImageData(0, 0, 40, 40).data;
    const votes = new Map(), samples = [];
    for (let i = 2; i < 38; i += 2) {
      const offsets = [i, 39 * 40 + i, 40 * i, 40 * i + 39];
      offsets.forEach((offset, edge) => {
        const [r, g, b] = [bytes[offset * 4], bytes[offset * 4 + 1], bytes[offset * 4 + 2]];
        if (Math.min(r, g, b) < 225 || Math.max(r, g, b) - Math.min(r, g, b) > 25) return;
        const rgb = [r, g, b];
        const key = rgb.map(n => Math.round(n / 4)).join(',');
        votes.set(key, (votes.get(key) || 0) + 1);
        samples.push({ rgb, edge, key });
      });
    }
    if (!samples.length) return whitePaper;
    const winning = [...votes].sort((a, b) => b[1] - a[1])[0][0];
    const seed = samples.find(s => s.key === winning).rgb;
    const same = samples.filter(s => s.rgb.every((v, i) => Math.abs(v - seed[i]) <= 4));
    if (same.length < 45 || new Set(same.map(s => s.edge)).size < 3) return whitePaper;
    return [0, 1, 2].map(channel => {
      const values = same.map(s => s.rgb[channel]).sort((a, b) => a - b);
      return values[Math.floor(values.length / 2)];
    });
  } catch (error) {
    return whitePaper;
  }
}

function rgb(tone) { return 'rgb(' + tone.join(',') + ')'; }

function setSurround(tone) {
  const color = rgb(tone);
  if (color === surroundingColor) return;
  document.documentElement.style.setProperty('--paper-surround', color);
  surroundingColor = color;
  const [r, g, b] = tone;
  bridge('onPaperColor', ReaderAppearance.id, (r << 16) | (g << 8) | b);
}

function indexBaseline(item) {
  const y = item.transform[5];
  // The original book placed every baseline on a hundredth of a point.
  return originalStoryOffsets ? Math.round(y * (610 / 545) * 100) / 100 : y;
}

function indexText(items, spans) {
  let text = '';
  let previous = null;
  let previousInk = null;
  const runs = [];
  const byNode = new WeakMap();
  const textItems = items.filter(item => typeof item.str === 'string');
  for (let i = 0; i < spans.length; i++) {
    const item = textItems[i];
    if (!item) break;
    const hasInk = Boolean(item.str.trim());
    let paragraphBreak = false;
    if (hasInk && previousInk) {
      const step = Math.abs(indexBaseline(item) - indexBaseline(previousInk));
      const smaller = Math.max(1, Math.min(item.height, previousInk.height));
      const larger = Math.max(smaller, item.height, previousInk.height);
      paragraphBreak = step > larger * 1.8 || (larger > smaller * 1.3 && step > smaller * .65);
    }
    if (paragraphBreak) {
      text += '\n\n';
    } else if (previous && !/\s$/u.test(text) && !/^\s/u.test(item.str)) {
      if (previous.hasEOL) {
        text += '\n';
      } else if (item.str && previous.str && previous.dir === 'ltr' && item.dir === 'ltr') {
        const height = Math.abs(previous.height) || 10;
        const dx = item.transform[4] - (previous.transform[4] + previous.width);
        const dy = Math.abs(indexBaseline(item) - indexBaseline(previous));
        if (dy > height * .6 || dx > height * .16) text += ' ';
      }
    }
    const start = text.length;
    text += item.str;
    const node = spans[i].firstChild;
    if (node && node.nodeType === Node.TEXT_NODE && item.str.length) {
      const run = { node, start, end: text.length };
      byNode.set(node, run);
      runs.push(run);
    }
    previous = item;
    if (hasInk) previousInk = item;
  }
  const words = [];
  for (const match of text.matchAll(wordPattern)) {
    words.push({ start: match.index, end: match.index + match[0].length });
  }
  return { text, runs, byNode, words };
}

function getRange(start, end) {
  if (!view || !view.index || start >= end) return null;
  const runs = view.index.runs;
  const first = runs.find(r => r.end > start && r.start < end);
  if (!first) return null;
  let last = first;
  for (const run of runs) {
    if (run.start >= end) break;
    if (run.end > start) last = run;
  }
  const range = document.createRange();
  range.setStart(first.node, Math.max(0, start - first.start));
  range.setEnd(last.node, Math.min(last.node.length, end - last.start));
  return range;
}

function paintOffsets(start, end, destination, color, state = view) {
  if (!state?.index || start >= end) return;
  const origin = state.paper.getBoundingClientRect();
  const fit = origin.width / state.viewport.width || 1;
  const range = document.createRange();
  for (const run of state.index.runs) {
    if (run.end <= start) continue;
    if (run.start >= end) break;
    range.setStart(run.node, Math.max(0, start - run.start));
    range.setEnd(run.node, Math.min(run.node.length, end - run.start));
    for (const rect of range.getClientRects()) {
      if (rect.width < .1 || rect.height < 1) continue;
      const mark = document.createElement('i');
      mark.style.left = (rect.left - origin.left) / fit + 'px';
      mark.style.top = (rect.top - origin.top) / fit + 'px';
      mark.style.width = rect.width / fit + 'px';
      mark.style.height = rect.height / fit + 'px';
      if (color) mark.style.backgroundColor = ReaderAppearance.marker(color);
      destination.appendChild(mark);
    }
  }
}

function escaped(word) {
  return word.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&');
}

function applySaved(state = view) {
  if (!state?.index) return;
  discardTurnImage(state);
  state.marks.replaceChildren();
  const savedWords = inkCache.get(state.number)?.words;
  if (!savedWords?.length) return;
  const text = state.index.text;
  const fragment = document.createDocumentFragment();
  const boundary = /[\p{L}\p{M}\p{N}'’\u2010\u2011-]/u;
  for (const word of new Set(savedWords)) {
    if (!word) continue;
    const expression = new RegExp(escaped(word).replace(/\s+/gu, '\\s+'), 'giu');
    let m;
    while ((m = expression.exec(text))) {
      if (boundary.test(text[m.index - 1] || '') || boundary.test(text[expression.lastIndex] || '')) continue;
      paintOffsets(m.index, expression.lastIndex, fragment, null, state);
    }
  }
  state.marks.appendChild(fragment);
}

function applyAnnotations(state = view) {
  if (!state?.index) return;
  discardTurnImage(state);
  const layer = state.annotations;
  layer.replaceChildren();
  const annotations = inkCache.get(state.number)?.annotations || [];
  let visible = [];
  for (const mark of annotations) {
    if (mark.end > state.index.text.length) continue;
    // Later annotations take precedence where two ranges overlap.
    const clipped = [];
    for (const earlier of visible) {
      if (earlier.end <= mark.start || earlier.start >= mark.end) {
        clipped.push(earlier);
      } else {
        if (earlier.start < mark.start) clipped.push({ ...earlier, end: mark.start });
        if (earlier.end > mark.end) clipped.push({ ...earlier, start: mark.end });
      }
    }
    clipped.push(mark);
    visible = clipped;
  }
  const fragment = document.createDocumentFragment();
  for (const mark of visible) paintOffsets(mark.start, mark.end, fragment, mark.color, state);
  layer.appendChild(fragment);
}

function markerList(list) {
  const annotations = [];
  for (const item of list) {
    if (!item || !Number.isInteger(item.start) || !Number.isInteger(item.end) ||
        item.start < 0 || item.end <= item.start || typeof item.color !== 'string') continue;
    const key = item.color.toLowerCase();
    const color = Object.hasOwn(palette, key) ? palette[key] : /^#[0-9a-f]{6}$/.test(key) ? key : null;
    if (color) annotations.push({ start: item.start, end: item.end, color });
  }
  return annotations;
}

function inkFor(page) {
  if (!inkCache.has(page)) {
    if (inkCache.size >= 8) inkCache.delete(inkCache.keys().next().value);
    inkCache.set(page, { words: [], annotations: [] });
  }
  return inkCache.get(page);
}

function wordList(words) {
  return words.filter(w => typeof w === 'string' && w.trim()).map(w => normalSpace(w).slice(0, 240));
}

function readPageInk(state) {
  const native = window.ReaderBridge;
  if (native && typeof native.pageInk === 'function') {
    try {
      const raw = native.pageInk(token, state.number);
      const ink = JSON.parse(raw);
      state.webInk = raw;
      if (ink && Array.isArray(ink.words) && Array.isArray(ink.annotations)) {
        const cached = inkFor(state.number);
        cached.words = wordList(ink.words);
        cached.annotations = markerList(ink.annotations);
        state.inkLoaded = true;
      }
    } catch (error) { console.warn('Не удалось прочитать пометки страницы.', error.message); }
  }
  applySaved(state);
  applyAnnotations(state);
}

function setAnnotations(page, list) {
  page = Number(page);
  if (page !== desiredPage && page !== view?.number || !Array.isArray(list)) return;
  inkFor(page).annotations = markerList(list);
  if (page === view?.number) applyAnnotations();
  if (page === preparedJob?.state?.number) applyAnnotations(preparedJob.state);
}

function setSavedWords(page, words) {
  page = Number(page);
  if (page !== desiredPage && page !== view?.number || !Array.isArray(words)) return;
  inkFor(page).words = wordList(words);
  if (page === view?.number) applySaved();
  if (page === preparedJob?.state?.number) applySaved(preparedJob.state);
}

function sentenceBounds(start, end) {
  const source = view.index.text;
  const stops = /\n{2,}|[.!?…]+(?:["'’”»)\]]+)?(?=\s|$)/gu;
  let left = 0, right = source.length;
  let match;
  while ((match = stops.exec(source))) {
    const preceding = source.slice(Math.max(0, match.index - 8), match.index);
    if (match[0] === '.' && /(?:\b(?:Mr|Mrs|Ms|Dr|Prof|St|e\.g|i\.e)|\b[A-Z])$/u.test(preceding)) continue;
    if (stops.lastIndex <= start) left = stops.lastIndex;
    else if (stops.lastIndex >= end) { right = stops.lastIndex; break; }
  }
  while (left < start && /\s/u.test(source[left])) left++;
  while (right > end && /\s/u.test(source[right - 1])) right--;
  return { start: left, end: right };
}

function emitSelection(start, end, forMarker, selectedWord) {
  if (!view?.index || view.number !== desiredPage) return false;
  const source = view.index.text;
  while (start < end && /\s/u.test(source[start])) start++;
  while (end > start && /\s/u.test(source[end - 1])) end--;
  if (end <= start) return false;
  const term = selectedWord || normalSpace(source.slice(start, end));
  const useMarker = forMarker && typeof window.ReaderBridge?.onAnnotationTarget === 'function';
  if (!useMarker && term.length > 240) return false;
  const bounds = sentenceBounds(start, end);
  view.focus.replaceChildren();
  paintOffsets(start, end, view.focus);
  if (useMarker) {
    bridge('onAnnotationTarget', term, normalSpace(source.slice(bounds.start, bounds.end)),
      view.number, start, end, bounds.start, bounds.end);
  } else {
    const a = Math.max(bounds.start, start - 240), b = Math.min(bounds.end, end + 240);
    const sentence = (a > bounds.start ? '…' : '') + normalSpace(source.slice(a, b)) + (b < bounds.end ? '…' : '');
    bridge('onWordSelected', term, sentence, view.number);
  }
  return true;
}

function selectedOffsets() {
  if (!view || !view.index) return null;
  if (touchRanges.selection && view.number === desiredPage) return { ...touchRanges.selection };
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  // Android's Select all may use document-level boundaries. Intersect with this
  // page's text runs so a toolbar, an adjacent preview or a status line is excluded.
  if (!range.intersectsNode(view.layer)) return null;
  // Android may place a handle at the boundary of an element rather than in a text node.
  const intersecting = view.index.runs.filter(run => range.intersectsNode(run.node));
  if (!intersecting.length) return null;
  const first = intersecting[0], last = intersecting[intersecting.length - 1];
  const start = first.start + (range.startContainer === first.node ? range.startOffset : 0);
  const end = last.start + (range.endContainer === last.node ? range.endOffset : last.node.length);
  return start < end ? { start, end } : null;
}

function actionableSelection() {
  let offsets = selectedOffsets();
  if (!offsets && lastSelection?.page === view?.number && performance.now() < lastSelection.until) offsets = lastSelection;
  return offsets || (finishedMark?.page === view?.number ? finishedMark : null);
}

function isPaintTool() { return readerTool === 'marker' || readerTool === 'erase'; }

function dismissWordTranslation() {
  clearTimeout(translationTimer);
  translationAnchor = null;
  translationBubble.hidden = true;
}

function placeWordTranslation() {
  if (!translationAnchor || translationBubble.hidden) return;
  const word = translationAnchor.getBoundingClientRect();
  const viewport = window.visualViewport;
  const scale = viewport?.scale || 1;
  const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
  const width = viewport?.width || innerWidth, height = viewport?.height || innerHeight;
  if (!word.width || word.right <= left || word.left >= left + width ||
      word.bottom <= top || word.top >= top + height) {
    dismissWordTranslation();
    return;
  }
  // Keep the bubble readable at pinch zoom while anchoring it to the PDF text range.
  translationBubble.style.maxWidth = Math.min(300, width * scale - 16) + 'px';
  translationBubble.style.transform = 'scale(' + (1 / scale) + ')';
  const w = translationBubble.offsetWidth / scale, h = translationBubble.offsetHeight / scale;
  const gap = 9 / scale, margin = 8 / scale;
  const center = (Math.max(left, word.left) + Math.min(left + width, word.right)) / 2;
  const x = Math.max(left + margin, Math.min(center - w / 2, left + width - w - margin));
  const below = word.top - gap - h < top + margin;
  const y = below ? word.bottom + gap : word.top - gap - h;
  translationBubble.classList.toggle('below', below);
  translationBubble.style.left = x + 'px';
  translationBubble.style.top = Math.max(top + margin, Math.min(y, top + height - h - margin)) + 'px';
  translationBubble.style.setProperty('--arrow-x',
    Math.max(10, Math.min((center - x) * scale, translationBubble.offsetWidth - 10)) + 'px');
}

function showWordTranslation(requestId, translation) {
  if (requestId !== wordRequestId || !translationAnchor || readerTool !== 'dictionary' || document.hidden) return;
  translationBubble.firstElementChild.textContent = translation || 'Перевод не найден';
  translationBubble.hidden = false;
  placeWordTranslation();
  clearTimeout(translationTimer);
  translationTimer = setTimeout(dismissWordTranslation, 5000);
}
window.visualViewport?.addEventListener('resize', placeWordTranslation);
window.visualViewport?.addEventListener('scroll', placeWordTranslation);

function sendQuickWord(start, end, selectedWord) {
  if (!view?.index || view.number !== desiredPage || turn) return false;
  const word = selectedWord || normalSpace(view.index.text.slice(start, end));
  if (!word || word.length > 240) return false;
  const sentence = sentenceBounds(start, end);
  const example = normalSpace(view.index.text.slice(sentence.start, sentence.end));
  dismissWordTranslation();
  translationAnchor = getRange(start, end);
  bridge('onQuickWord', word, example, view.number, ++wordRequestId);
  return true;
}

function sendQuickMark(offsets, keepActions) {
  if (!isPaintTool() || !offsets || !view?.index || view.number !== desiredPage || turn) return;
  const source = view.index.text;
  let { start, end } = offsets;
  while (start < end && /\s/u.test(source[start])) start++;
  while (end > start && /\s/u.test(source[end - 1])) end--;
  if (start < 0 || end > source.length || start >= end) return;
  const color = readerTool === 'erase' ? 'erase' : toolColor;
  if (!(finishedMark?.page === view.number && finishedMark.start === start &&
      finishedMark.end === end && finishedMark.color === color)) {
    bridge('onQuickMark', view.number, start, end, color);
  }
  if (touchRanges.selection) touchRanges.clear();
  lastSelection = null;
  view.focus.replaceChildren();
  view.focus.classList.remove('paintPreview');
  // Keep the final range for Copy, without retaining a half-completed native handle
  // selection which could re-commit an intermediate mark.
  finishedMark = keepActions ? { page: view.number, start, end, color } : null;
  getSelection().removeAllRanges();
  selectionActions.hidden = !keepActions;
}

function setReaderTool(mode, color, applyExisting) {
  if (!['read', 'marker', 'dictionary', 'erase'].includes(mode)) return;
  if (mode !== readerTool) dismissWordTranslation();
  const offsets = applyExisting ? actionableSelection() : null;
  if (paintDrag?.active && view) { view.focus.replaceChildren(); view.focus.classList.remove('paintPreview'); }
  paintDrag = null;
  if (!applyExisting && mode !== readerTool && finishedMark) {
    finishedMark = null;
    selectionActions.hidden = !selectedOffsets();
  }
  readerTool = mode;
  if (Object.hasOwn(palette, color)) toolColor = color;
  document.documentElement.dataset.readerTool = mode;
  if (isPaintTool()) {
    document.documentElement.style.setProperty('--tool-selection', mode === 'erase' ? '#73827a55' : palette[toolColor] + '76');
  } else document.documentElement.style.removeProperty('--tool-selection');
  if (offsets && isPaintTool()) sendQuickMark(offsets, true);
  else if (offsets && mode === 'dictionary') lookUpSelection(offsets, true);
}

function plainSelection(offsets) {
  if (!offsets || !view?.index || view.number !== desiredPage) return '';
  const text = view.index.text.slice(offsets.start, offsets.end);
  // Keep the PDF index intact for saved markers. In copied prose, a soft line
  // wrap is a space, while a blank line remains a paragraph break.
  return text.replace(/\u00ad(?:[ \t]*\n(?!\s*\n)[ \t]*)?/gu, '')
    .split(/\n[^\S\n]*\n(?:[^\S\n]*\n)*/gu)
    .map(paragraph => paragraph.replace(/([-\u2010\u2011])[^\S\n]*\n[^\S\n]*(?=\p{L})/gu, '$1')
      .replace(/\s+/gu, ' ').trim())
    .join('\n\n').trim();
}

function copySelection() {
  const offsets = actionableSelection();
  const text = plainSelection(offsets);
  if (!text) return;
  // Android may dismiss its action menu before the on-screen button receives
  // the click. Rebuild that same range so the user's selection stays visible.
  if (!selectedOffsets()) {
    const range = getRange(offsets.start, offsets.end);
    if (!range) return;
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
  const native = window.ReaderBridge;
  if (native && typeof native.copyText === 'function' && native.copyText(token, text)) return;
  if (document.execCommand('copy')) return;
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).catch(() => tell('Не удалось скопировать выделенный текст.'));
  } else tell('Не удалось скопировать выделенный текст.');
}

function lookUpSelection(offsets, quick) {
  if (!offsets || !view?.index || view.number !== desiredPage || turn) return;
  const text = plainSelection(offsets);
  const words = text.matchAll(wordPattern);
  const first = words.next().value;
  if (!first) { tell('Выделите текст для перевода.'); return; }
  if (text.length > phraseLimit) { tell('Можно перевести до 4000 символов. Сократите выделение.'); return; }
  tell('');
  if (!words.next().done) {
    dismissWordTranslation();
    const bounds = sentenceBounds(offsets.start, offsets.end);
    const start = Math.max(bounds.start, offsets.start - 240), end = Math.min(bounds.end, offsets.end + 240);
    const context = (start > bounds.start ? '…' : '') + plainSelection({start, end}) + (end < bounds.end ? '…' : '');
    bridge('onPhraseSelected', text, context, view.number);
  } else if (quick) {
    sendQuickWord(offsets.start, offsets.end, first[0]);
  } else if (!emitSelection(offsets.start, offsets.end, false, first[0])) {
    tell('Выделите слово длиной до 240 символов.');
    return;
  }
  clearSelection();
}
const saveSelection = () => lookUpSelection(actionableSelection(), readerTool === 'dictionary');
const translateSelection = () => lookUpSelection(actionableSelection(), false);
function annotateSelection() {
  const offsets = actionableSelection();
  if (!offsets) return;
  if (isPaintTool()) { sendQuickMark(offsets, true); return; }
  if (!emitSelection(offsets.start, offsets.end, true)) return;
  clearSelection();
}

function hitWord(x, y, snap) {
  if (!view?.index) return null;
  const range = document.caretRangeFromPoint(x, y);
  const run = range && view.index.byNode.get(range.startContainer);
  if (!run) return;
  const offset = run.start + range.startOffset;
  for (const word of view.index.words) {
    if (word.start > offset) break;
    if (word.end < offset) continue;
    const candidate = getRange(word.start, word.end);
    if (!candidate) continue;
    const inside = Array.from(candidate.getClientRects()).some(r =>
      x >= r.left - 1.5 && x <= r.right + 1.5 && y >= r.top - 2 && y <= r.bottom + 2);
    if (snap || inside) return word;
  }
}

async function openPageLink(state, dest) {
  const active = () => state === view && state.number === desiredPage && !turn && readerTool === 'read';
  if (!active()) return;
  try {
    const target = typeof dest === 'string' ? await book.getDestination(dest) : dest;
    if (!Array.isArray(target) || !target.length) return;
    const ref = target[0];
    let index;
    if (Number.isInteger(ref)) index = ref;
    else if (Number.isInteger(ref?.num) && Number.isInteger(ref.gen)) index = await book.getPageIndex(ref);
    if (active() && Number.isInteger(index) && index >= 0 && index < book.numPages) goToPage(index + 1);
  } catch {
    // Imported files can contain unresolved destinations.
  }
}

function installPageLinks(state, annotations) {
  const { viewport, paper } = state;
  const links = [];
  for (const a of annotations) {
    if (a.subtype !== 'Link' || a.url || a.unsafeUrl || a.action || a.attachment ||
        !(typeof a.dest === 'string' && a.dest || Array.isArray(a.dest) && a.dest.length) ||
        !Array.isArray(a.rect) || a.rect.length !== 4 || !a.rect.every(Number.isFinite)) continue;
    const [x1, y1] = viewport.convertToViewportPoint(a.rect[0], a.rect[1]);
    const [x2, y2] = viewport.convertToViewportPoint(a.rect[2], a.rect[3]);
    const x = Math.max(0, Math.min(x1, x2)) / viewport.width, y = Math.max(0, Math.min(y1, y2)) / viewport.height;
    const right = Math.min(viewport.width, Math.max(x1, x2)) / viewport.width;
    const bottom = Math.min(viewport.height, Math.max(y1, y2)) / viewport.height;
    if (right > x && bottom > y) links.push({ x, y, right, bottom, dest: a.dest, title: a.contentsObj?.str });
  }
  if (!links.length) return;
  state.links = links;
  const layer = layerElement('pageLinks');
  // Pointer events stay with the native text layer for long press/drag and the
  // palette. The same destinations remain keyboard and screen-reader actions.
  const sheet = paper.getBoundingClientRect();
  const runs = (state.index?.runs || []).map(run => {
    const rect = run.node.parentElement.getBoundingClientRect();
    return { text: run.node.textContent, x: (rect.left + rect.width * .5 - sheet.left) / sheet.width,
      y: (rect.top + rect.height * .5 - sheet.top) / sheet.height };
  });
  for (const link of links) {
    const button = document.createElement('button');
    button.type = 'button';
    const label = link.title || normalSpace(runs.filter(run => run.x >= link.x && run.x <= link.right &&
      run.y >= link.y && run.y <= link.bottom).map(run => run.text).join(' '));
    button.setAttribute('aria-label', label ? 'Перейти к разделу «' + label + '»' : 'Перейти к разделу книги');
    Object.assign(button.style, { left: link.x * 100 + '%', top: link.y * 100 + '%',
      width: (link.right - link.x) * 100 + '%', height: (link.bottom - link.y) * 100 + '%' });
    button.addEventListener('click', event => { event.stopPropagation(); openPageLink(state, link.dest); });
    layer.appendChild(button);
  }
  paper.appendChild(layer);
}

function wordAtPoint(event) {
  if (turn || !view || !view.paper.contains(event.target) || Date.now() < blockTapUntil || selectedOffsets()) return;
  if (readerTool === 'read' && view.links) {
    const rect = view.paper.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width, y = (event.clientY - rect.top) / rect.height;
    const link = view.links.find(link => x >= link.x && x <= link.right && y >= link.y && y <= link.bottom);
    if (link) { openPageLink(view, link.dest); return; }
  }
  if (!view.index || !view.layer.contains(event.target)) return;
  const word = hitWord(event.clientX, event.clientY, false);
  if (!word) return;
  if (isPaintTool()) sendQuickMark(word, false);
  else if (readerTool === 'dictionary') sendQuickWord(word.start, word.end);
  else emitSelection(word.start, word.end, true);
}

function themePage(state) {
  if (!state?.originalTone || state.themeId === ReaderAppearance.id) return;
  discardTurnImage(state);
  const previous = state.texture || state.canvas;
  const next = ReaderAppearance.texture(state.canvas,state);
  if (next !== previous) previous.replaceWith(next);
  if (previous !== state.canvas && previous !== next) previous.width = previous.height = 0;
  state.texture = next;
  state.themeId = ReaderAppearance.id;
  state.paperTone = ReaderAppearance.tone(state.originalTone);
  if (state.detail) {
    state.detail.clear();
    state.detail.schedule();
  }
  applyAnnotations(state);
}

function setReadingTheme(id) {
  const before = ReaderAppearance.id;
  ReaderAppearance.select(id);
  if (ReaderAppearance.id === before) return;
  themePage(view);
  themePage(preparedJob?.state);
  if (view) setSurround(view.paperTone);
  // The curl holds raster snapshots. Refresh both sides if a theme changes
  // while a turn is settling or waiting for the neighbouring page.
  if (turn?.renderer) refreshFoldTheme(turn);
}

function present(state, resetScroll) {
  if (!state.inkLoaded && typeof window.ReaderBridge?.pageInk === 'function') readPageInk(state);
  themePage(state);
  const previous = view;
  view = state;
  setSurround(state.paperTone);
  if (preparedJob?.state === state) preparedJob = null;
  if (previous && previous.number !== state.number) lastDirection = Math.sign(state.number - previous.number);
  state.paper.classList.remove('preparing');
  state.paper.removeAttribute('aria-hidden');
  retainPrevious(previous, state);
  tell(state.textUnavailable ? 'Эта страница открыта как изображение. Текстовый слой недоступен.' : '');
  scanNote.hidden = state.textUnavailable || Boolean(state.index?.words.length);
  fitDuringResize(state, pageArea());
  if (resetScroll) window.scrollTo(0, 0);
  state.detail = new window.PageZoomDetail(state);
  bridge('onPageChanged', state.number, book.numPages);
  if (!previous) window.PageCurl?.warmUp?.();
  preloadNeighbors(state);
}

async function renderPage(job) {
    const { number, width, height } = job;
    const page = await book.getPage(number);
    if (job.cancelled) return null;
    const annotations = page.getAnnotations({ intent: 'display' }).catch(() => []);
    const natural = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(width / natural.width, height / natural.height) });
    const paper = layerElement('paper preparing');
    paper.setAttribute('aria-hidden', 'true');
    paper.style.width = viewport.width + 'px';
    paper.style.height = viewport.height + 'px';
    paper.style.setProperty('--total-scale-factor', viewport.scale);
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    const density = Math.min(Math.max(2, window.devicePixelRatio || 1), 3,
      Math.sqrt(4200000 / (viewport.width * viewport.height)), 8192 / Math.max(viewport.width, viewport.height));
    canvas.width = Math.max(1, Math.floor(viewport.width * density));
    canvas.height = Math.max(1, Math.floor(viewport.height * density));
    const marks = layerElement('marks');
    const colored = layerElement('annotations');
    const focus = layerElement('focusMark');
    const layer = layerElement('textLayer');
    marks.setAttribute('aria-hidden', 'true');
    colored.setAttribute('aria-hidden', 'true');
    focus.setAttribute('aria-hidden', 'true');
    paper.append(canvas, marks, colored, focus, layer);
    stage.appendChild(paper);
    const state = { paper, canvas, layer, marks, annotations: colored, focus, page, viewport, number };
    state.areaWidth = width; state.areaHeight = height;
    job.state = state;
    const transform = [canvas.width / viewport.width, 0, 0, canvas.height / viewport.height, 0, 0];
    state.renderTask = page.render({ canvas, canvasContext: canvas.getContext('2d', {alpha:false}), viewport, transform, recordImages:true });
    await state.renderTask.promise;
    if (job.cancelled) return null;
    state.originalTone = paperTone(canvas);
    themePage(state);
    let textUnavailable = false;
    try {
      const content = await page.getTextContent();
      if (job.cancelled) return null;
      state.textLayer = new pdfjs.TextLayer({ textContentSource: content, container: layer, viewport });
      // Some Android WebViews cannot resolve PDF.js dimensions that use CSS round().
      const swapped = viewport.rotation % 180 !== 0;
      layer.style.width = (swapped ? viewport.height : viewport.width) + 'px';
      layer.style.height = (swapped ? viewport.width : viewport.height) + 'px';
      const minFont = Number(layer.style.getPropertyValue('--min-font-size')) || 1;
      layer.style.setProperty('--inverse-min', 1 / minFont);
      await state.textLayer.render();
      if (job.cancelled) return null;
      state.index = indexText(content.items, state.textLayer.textDivs);
    } catch (error) {
      if (job.cancelled) return null;
      textUnavailable = true;
    }
    state.textUnavailable = textUnavailable;
    const pageAnnotations = await annotations;
    if (job.cancelled) return null;
    installPageLinks(state, pageAnnotations);
    readPageInk(state);
    return state;
}

function frameOf(paper) {
  const r = paper.getBoundingClientRect();
  const v = window.visualViewport;
  const left = Math.max(r.left, v?.offsetLeft || 0), top = Math.max(r.top, v?.offsetTop || 0);
  const right = Math.min(r.right, (v?.offsetLeft || 0) + (v?.width || innerWidth));
  const bottom = Math.min(r.bottom, (v?.offsetTop || 0) + (v?.height || innerHeight));
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

function turnScale(frame) {
  // Only the moving sheet uses this budget. The stationary PDF and its zoom tile keep full detail.
  return Math.min((window.devicePixelRatio || 1) * (window.visualViewport?.scale || 1), 2,
    Math.sqrt(720000 / (frame.width * frame.height)), 4096 / Math.max(frame.width, frame.height));
}

function discardTurnImage(state) {
  state.webRevision = (state.webRevision || 0) + 1;
  if (state.turnImage) state.turnImage.width = state.turnImage.height = 0;
  state.turnImage = null;
}

function turnImageKey(state, frame, scale, incoming) {
  const rect = state.paper.getBoundingClientRect();
  return [frame.width, frame.height, scale, rect.width, rect.height, rect.left - frame.left,
    rect.top - frame.top + (incoming ? window.scrollY : 0)].join(',');
}

function warmTurnImage(state) {
  if (!view || !window.PageCurl || document.hidden || (window.visualViewport?.scale || 1) !== 1 ||
      matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const frame = frameOf(view.paper);
  if (frame.width < 8 || frame.height < 8) return;
  const scale = turnScale(frame), incoming = state !== view;
  const key = turnImageKey(state, frame, scale, incoming);
  if (state.turnImage && state.turnImageKey === key) return;
  discardTurnImage(state);
  state.turnImage = snapshot(state, frame, scale, incoming);
  state.turnImageKey = key;
}

function snapshot(state, frame, scale, incoming) {
  if (state.turnImage && (window.visualViewport?.scale || 1) === 1 &&
      state.turnImageKey === turnImageKey(state, frame, scale, incoming)) {
    const ready = state.turnImage;
    state.turnImage = null; // Transfer ownership to this turn.
    return ready;
  }
  const image = document.createElement('canvas');
  image.width = Math.max(1, Math.round(frame.width * scale));
  image.height = Math.max(1, Math.round(frame.height * scale));
  const ctx = image.getContext('2d', {alpha:false});
  ctx.scale(image.width / frame.width, image.height / frame.height);
  ctx.fillStyle = rgb(state.paperTone || warmPaper);
  ctx.fillRect(0, 0, frame.width, frame.height);
  const rect = state.paper.getBoundingClientRect();
  const dx = rect.left - frame.left;
  // The committed page starts at scrollY=0. At pinch zoom the visual viewport
  // can keep its own vertical offset, which is already included in frame.top.
  const dy = rect.top + (incoming ? window.scrollY : 0) - frame.top;
  ctx.translate(dx, dy);
  ctx.scale(rect.width / state.viewport.width, rect.height / state.viewport.height);
  ctx.drawImage(state.texture || state.canvas, 0, 0, state.viewport.width, state.viewport.height);
  state.detail?.paintInto(ctx);
  const style = getComputedStyle(document.documentElement);
  ctx.fillStyle = style.getPropertyValue('--reading-line').trim();
  for (const mark of state.marks.children) {
    ctx.fillRect(parseFloat(mark.style.left), parseFloat(mark.style.top) + parseFloat(mark.style.height) - 1,
      parseFloat(mark.style.width), 1);
  }
  ctx.globalAlpha = Number(style.getPropertyValue('--reading-marker-opacity'));
  ctx.globalCompositeOperation = style.getPropertyValue('--reading-marker-blend').trim() || 'source-over';
  for (const mark of state.annotations.children) {
    ctx.fillStyle = mark.style.backgroundColor;
    ctx.fillRect(parseFloat(mark.style.left), parseFloat(mark.style.top),
      parseFloat(mark.style.width), parseFloat(mark.style.height));
  }
  return image;
}

// Included in the Mini App's PDF reader by prepare_pdf_web.py. PDF.js owns the
// stationary pages; the curl borrows flattened images until its compositor is detached.
let retainedJob = null;
const fitForCurl = () => !window.polyaPdfPage.closed && window.polyaPdfPage.getZoom() < 1.02;
const desktopPointer = matchMedia('(hover: hover) and (pointer: fine)');
const clamp = n => Math.max(0, Math.min(1, n));

function matchesArea(job, number, width, height) {
  return job && job.number === number && job.width === width && job.height === height;
}

function releaseJob(job) {
  if (!job) return;
  job.cancelled = true;
  if (job.state && job.state !== view) dispose(job.state);
}

function startJob(number, width, height) {
  const job = {number, width, height, cancelled:false};
  job.promise = renderPage(job).catch(error => {
    if (job.cancelled) return null;
    if (preparedJob === job) preparedJob = null;
    if (retainedJob === job) retainedJob = null;
    dispose(job.state);
    throw error;
  });
  return job;
}

function getPrepared(number) {
  const {width, height} = pageArea();
  if (matchesArea(preparedJob, number, width, height)) return preparedJob;
  releaseJob(preparedJob);
  if (matchesArea(retainedJob, number, width, height)) {
    preparedJob = retainedJob;
    retainedJob = null;
  } else {
    preparedJob = startJob(number, width, height);
  }
  return preparedJob;
}

function retainPrevious(old, current) {
  if (!old || old === current) return;
  if (Math.abs(old.number-current.number) !== 1 || !fitForCurl() ||
      old.areaWidth !== current.areaWidth || old.areaHeight !== current.areaHeight) {
    dispose(old);
    releaseJob(retainedJob);
    retainedJob = null;
    return;
  }
  releaseJob(retainedJob);
  old.detail?.dispose();
  old.detail = null;
  old.paper.classList.remove('curlFront', 'curlUnder');
  old.paper.classList.add('preparing');
  old.paper.setAttribute('aria-hidden', 'true');
  retainedJob = {number:old.number, width:old.areaWidth, height:old.areaHeight,
    cancelled:false, state:old, promise:Promise.resolve(old)};
}

function updateInkAndTheme(state) {
  themePage(state);
  const raw = window.ReaderBridge.pageInk(token, state.number);
  if (raw !== state.webInk) readPageInk(state);
}

function preloadNeighbors(current) {
  clearTimeout(preloadTimer);
  const idle = () => !turn && view === current && desiredPage === current.number && !document.hidden && fitForCurl();
  preloadTimer = setTimeout(async () => {
    if (!idle()) return;
    if (!desktopPointer.matches) warmTurnImage(current);
    const directions = desktopPointer.matches ? [lastDirection] : [lastDirection, -lastDirection];
    for (const dir of directions) {
      if (!idle()) return;
      const n = current.number + dir;
      if (n < 1 || n > book.numPages) continue;
      const {width,height} = pageArea();
      let job;
      if (dir === lastDirection) job = getPrepared(n);
      else {
        if (!matchesArea(retainedJob, n, width, height)) {
          releaseJob(retainedJob);
          retainedJob = startJob(n, width, height);
        }
        job = retainedJob;
      }
      try {
        const ready = await job.promise;
        if (ready && !job.cancelled && idle()) {
          updateInkAndTheme(ready);
          if (!desktopPointer.matches) warmTurnImage(ready);
        }
      } catch { /* The requested page will be retried if the reader actually needs it. */ }
    }
  }, 50);
}

function releaseFold(t, cache) {
  t.renderer?.dispose();
  t.renderer = null;
  t.overlay?.remove();
  t.overlay = null;
  function finish(state, image, revision) {
    if (!image) return;
    if (cache && state && state.paper.isConnected && state.webRevision === revision && fitForCurl()) {
      // Reusing the last fold lets the user immediately swipe back without
      // allocating a second copy of either page. The mini reader never scrolls its window.
      discardTurnImage(state);
      state.turnImage = image;
      state.turnImageKey = turnImageKey(state, t.frame, t.scale, false);
    } else image.width = image.height = 0;
  }
  finish(t.origin, t.front, t.frontRevision);
  finish(t.state, t.under, t.underRevision);
  t.front = t.under = null;
}

function closeCurl() {
  if (!turn) return;
  const t = turn;
  turn = null;
  clearTimeout(t.delay);
  cancelAnimationFrame(t.raf);
  cancelAnimationFrame(t.dragFrame);
  releaseFold(t, true);
  t.origin.paper.classList.remove('curlFront');
  t.state?.paper.classList.remove('curlUnder');
  if (t.showedStatus) tell('');
  if (view?.paperTone) setSurround(view.paperTone);
  view?.detail?.resume();
}

function stopWebTurns() {
  ++generation;
  clearTimeout(preloadTimer);
  clearTimeout(resizeTimer);
  closeCurl();
  releaseJob(preparedJob);
  releaseJob(retainedJob);
  preparedJob = retainedJob = null;
  if (view) { dispose(view); view = null; }
}

function attachFold(t) {
  if (!t.state || !t.effect) return;
  const frontFrame = frameOf(t.origin.paper), backFrame = frameOf(t.state.paper);
  const left = Math.min(frontFrame.left, backFrame.left), top = Math.min(frontFrame.top, backFrame.top);
  t.frame = {left, top, width:Math.max(frontFrame.left+frontFrame.width,backFrame.left+backFrame.width)-left,
    height:Math.max(frontFrame.top+frontFrame.height,backFrame.top+backFrame.height)-top};
  if (t.frame.width < 8 || t.frame.height < 8) return;
  t.scale = turnScale(t.frame);
  t.origin.detail?.pause();
  t.front = snapshot(t.origin, t.frame, t.scale, false);
  t.under = snapshot(t.state, t.frame, t.scale, true);
  t.frontRevision = t.origin.webRevision;
  t.underRevision = t.state.webRevision;
  const overlay = t.overlay = window.PageCurl.createCanvas();
  overlay.id = 'pageCurl';
  overlay.setAttribute('aria-hidden','true');
  overlay.dataset.direction = t.direction > 0 ? 'forward' : 'backward';
  Object.assign(overlay.style, {left:t.frame.left+'px', top:t.frame.top+'px',
    width:t.frame.width+'px',height:t.frame.height+'px'});
  overlay.width = t.front.width;
  overlay.height = t.front.height;
  const grabY = t.grip ? clamp((t.grip.startClientY-t.frame.top) / t.frame.height) : .87;
  const grabX = t.grip ? clamp((t.grip.startClientX-t.frame.left) / t.frame.width) : undefined;
  t.renderer = new window.PageCurl(overlay, t.front, t.under, t.direction, grabY, ReaderAppearance.reverse, grabX);
  drawCurl(t, t.progress);
  document.body.append(overlay);
  t.origin.paper.classList.add('curlFront');
  t.state.paper.classList.add('curlUnder');
}

function refreshFoldTheme(t) {
  if (!t.renderer) return;
  // The compositor may already be between the last JS-tracked position
  // and its destination. A palette change finishes the decision the reader made.
  if (t.goal !== null) { endCurl(t, t.goal === 1); return; }
  releaseFold(t, false);
  attachFold(t);
}

function newCurl(number, grip) {
  const frame = frameOf(view.paper);
  const t = turn = {number, origin:view, direction:Math.sign(number-view.number), frame, grip,
    clientX:grip?.startClientX, clientY:grip?.startClientY,
    manual:!!grip, goal:grip ? null : 1, progress:0, requested:0, raf:0, dragFrame:0,
    effect:!!window.PageCurl && fitForCurl() && !matchMedia('(prefers-reduced-motion: reduce)').matches};
  // An uncached PDF page may need network bytes or password-unlocked fonts.
  // Never unfold a duplicate of the visible page while waiting for the real one.
  t.delay = setTimeout(() => {
    if (turn === t && !t.state) { t.showedStatus = true; tell('Открываем страницу ' + number + '…'); }
  }, 230);
  return t;
}

function drawCurl(t, progress) {
  t.progress = clamp(progress);
  if (!t.renderer) return;
  const dragX = t.grip ? clamp((t.clientX-t.frame.left) / t.frame.width) : undefined;
  const dragY = t.grip ? clamp((t.clientY-t.frame.top) / t.frame.height) : .87;
  t.renderer.draw(t.progress, dragY, dragX);
  t.overlay.dataset.progress = t.progress.toFixed(3);
}

function endCurl(t, commit) {
  if (turn !== t) return;
  const ready = t.state;
  closeCurl();
  if (commit && ready) present(ready, true);
  else {
    desiredPage = view.number;
    preloadNeighbors(view);
  }
}

function settle(t, goal) {
  if (turn !== t) return;
  cancelAnimationFrame(t.raf);
  cancelAnimationFrame(t.dragFrame);
  t.dragFrame = 0;
  if (t.goal === null) drawCurl(t,t.requested);
  t.goal = goal;
  if (!t.state && goal === 1) return;
  if (!t.renderer || Math.abs(goal-t.progress)<.006) { endCurl(t, goal===1); return; }
  const start = performance.now(), from=t.progress;
  const duration = t.manual ? Math.max(95, Math.abs(goal-from)*(goal ? 310 : 235)) : 330;
  const renderer = t.renderer, revision = (t.settleRevision || 0) + 1;
  t.settleRevision = revision;
  const stillSettling = () => turn === t && t.goal === goal && t.renderer === renderer && t.settleRevision === revision;
  const step = now => {
    if (!stillSettling()) return;
    const u = clamp((now-start)/duration);
    drawCurl(t, from+(goal-from)*(t.manual ? 1-(1-u)**3 : u*u*(3-2*u)));
    if (u < 1) t.raf = requestAnimationFrame(step);
    else endCurl(t,goal===1);
  };
  if (typeof renderer.settle === 'function') {
    try {
      Promise.resolve(renderer.settle(from,goal,duration)).then(() => {
        if (stillSettling()) endCurl(t,goal===1);
      }, () => { if (stillSettling()) t.raf = requestAnimationFrame(step); });
      return;
    } catch { /* Older WebViews can fall back to the same fold driven by rAF. */ }
  }
  t.raf = requestAnimationFrame(step);
}

async function showPage(resetScroll, grip) {
  if (!book) return;
  dismissWordTranslation();
  const revision = ++generation;
  clearTimeout(preloadTimer);
  clearSelection();
  closeCurl();
  const area = pageArea();
  widthAtRender=area.width;
  heightAtRender=area.height;
  const number=desiredPage;
  if (!view) tell('Открываем страницу ' + number + '…');
  try {
    const t = resetScroll && view && number!==view.number && (grip || !desktopPointer.matches)
      ? newCurl(number,grip) : null;
    const state = await getPrepared(number).promise;
    if (!state || revision!==generation) return;
    updateInkAndTheme(state);
    if (!t) { present(state,resetScroll); return; }
    if (t!==turn) return;
    t.state=state;
    clearTimeout(t.delay);
    if (t.showedStatus) tell('');
    attachFold(t);
    if (t.goal===1) settle(t,1);
    else if (t.goal===null) drawCurl(t,t.requested);
  } catch (error) {
    if (revision!==generation) return;
    closeCurl();
    if (view) desiredPage=view.number;
    showFailure('Не удалось показать страницу ' + number + '.',error);
  }
}


function goToPage(value, grip) {
  let page = Number.parseInt(value, 10);
  if (!Number.isFinite(page)) return;
  page = Math.max(1, book ? Math.min(book.numPages, page) : page);
  if (page === desiredPage && view) return;
  if (turn && page === view.number) {
    ++generation;
    closeCurl();
    desiredPage = page;
    return;
  }
  desiredPage = page;
  showPage(true, grip);
}

const previousPage = () => goToPage(desiredPage - 1);
const nextPage = () => goToPage(desiredPage + 1);
window.reader = { goToPage, previousPage, nextPage, clearSelection, saveSelection, translateSelection, annotateSelection, copySelection, setReaderTool, setSavedWords, setAnnotations };
window.reader.setReadingTheme = setReadingTheme;
window.reader.showWordTranslation = showWordTranslation;
stage.addEventListener('click', wordAtPoint);
document.addEventListener('copy', event => {
  if (!event.clipboardData) return;
  const text = plainSelection(selectedOffsets());
  if (!text) return;
  event.clipboardData.setData('text/plain', text);
  event.preventDefault();
});
document.addEventListener('selectionchange', () => {
  if (touchRanges.selection) return;
  const offsets = selectedOffsets();
  if (offsets) lastSelection = { ...offsets, page: view.number, until: Infinity };
  else if (lastSelection && lastSelection.until === Infinity) lastSelection.until = performance.now() + 1200;
  selectionActions.hidden = mouseSelecting || (!offsets && !finishedMark);
});
selectionActions.addEventListener('mousedown', e => e.preventDefault());
saveButton.addEventListener('click', saveSelection);
translateButton.addEventListener('click', translateSelection);
annotateButton.addEventListener('click', annotateSelection);
copyButton?.addEventListener('click', copySelection);

// A paper-marker stroke is a single edit. While the finger moves we only paint a
// temporary overlay. In the gutter the existing page-curl gesture still owns the stroke.
document.addEventListener('touchstart', event => {
  contacts = event.touches.length;
  if (contacts > 1 && paintDrag?.active && view) {
    view.focus.replaceChildren();
    view.focus.classList.remove('paintPreview');
  }
  if (finishedMark && contacts === 1 && view?.paper.contains(event.target) && !selectedOffsets()) {
    finishedMark = lastSelection = null;
    selectionActions.hidden = true;
  }
  if (!isPaintTool() || turn || !view?.index || !view.layer.contains(event.target) ||
      contacts !== 1 || selectedOffsets()) { paintDrag = null; return; }
  finishedMark = null;
  selectionActions.hidden = true;
  const p = event.touches[0], word = hitWord(p.clientX, p.clientY, false);
  if (!word) { paintDrag = null; return; }
  const frame = frameOf(view.paper), margin = Math.min(20, frame.width * .07);
  if (p.clientX < frame.left + margin || p.clientX > frame.left + frame.width - margin) {
    paintDrag = null; return;
  }
  paintDrag = { word, x: p.screenX, y: p.screenY, since: performance.now(), active: false, offsets: word };
}, {capture:true, passive:true});

stage.addEventListener('touchmove', event => {
  const drag = paintDrag;
  if (!drag || contacts !== 1 || event.touches.length !== 1 ||
      (!event.cancelable && !stage.classList.contains('fitGestures'))) return;
  const p = event.touches[0], dx = p.screenX - drag.x, dy = p.screenY - drag.y;
  if (!drag.active) {
    if (selectedOffsets()) { paintDrag = null; return; }
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
    if (Math.abs(dy) > Math.abs(dx) && performance.now() - drag.since < 250) { paintDrag = null; return; }
    drag.active = true;
    gesture = null;
  }
  if (event.cancelable) event.preventDefault();
  const word = hitWord(p.clientX, p.clientY, true);
  if (!word) return;
  const offsets = {start: Math.min(drag.word.start, word.start), end: Math.max(drag.word.end, word.end)};
  if (drag.previewed && offsets.start === drag.offsets.start && offsets.end === drag.offsets.end) return;
  drag.offsets = offsets;
  drag.previewed = true;
  view.focus.replaceChildren();
  view.focus.classList.add('paintPreview');
  paintOffsets(offsets.start, offsets.end, view.focus, readerTool === 'erase' ? '#73827a' : palette[toolColor]);
}, {capture:true, passive:false});

function finishPaintTouch(event) {
  contacts = event.touches.length;
  if (paintDrag?.active) {
    if (event.type === 'touchend' && contacts === 0) {
      blockTapUntil = Date.now() + 500;
      sendQuickMark(paintDrag.offsets, true);
    } else if (view) {
      view.focus.replaceChildren();
      view.focus.classList.remove('paintPreview');
    }
  }
  paintDrag = null;
}
document.addEventListener('touchend', finishPaintTouch, { capture:true, passive:true });
document.addEventListener('touchcancel', finishPaintTouch, { capture:true, passive:true });
document.addEventListener('pointerdown', event => {
  mouseSelecting = (event.pointerType === 'mouse' || event.pointerType === 'pen') &&
    event.button === 0 && !!view?.layer.contains(event.target);
  if (mouseSelecting) selectionActions.hidden = true;
}, true);
function finishMouseSelection(event) {
  if (!mouseSelecting) return;
  mouseSelecting = false;
  const offsets = selectedOffsets();
  selectionActions.hidden = !offsets && !finishedMark;
  if (event.type !== 'pointerup' || !offsets || touchRanges.selection) return;
  if (isPaintTool()) sendQuickMark(offsets, true);
  else if (readerTool === 'dictionary') {
    const page = view;
    requestAnimationFrame(() => {
      if (view !== page || readerTool !== 'dictionary' || mouseSelecting || window.polyaPdfPage.closed) return;
      const current = selectedOffsets();
      const words = plainSelection(current).matchAll(wordPattern);
      if (!words.next().done && !words.next().done) lookUpSelection(current, true);
    });
  }
}
document.addEventListener('pointerup', finishMouseSelection, true);
document.addEventListener('pointercancel', finishMouseSelection, true);

function interruptDrag() {
  gesture = null;
  if (!turn?.manual || turn.goal === 1) return;
  ++generation;
  desiredPage = view.number;
  closeCurl();
}

stage.addEventListener('touchstart', event => {
  if (turn && turn.goal !== null && turn.state && event.touches.length === 1) endCurl(turn, turn.goal === 1);
  if (event.touches.length !== 1 || selectedOffsets() || !view || (turn && turn.goal !== 1) || !fitForCurl()) {
    if (event.touches.length > 1) interruptDrag();
    gesture = null;
    return;
  }
  const p = event.touches[0];
  const viewport = window.visualViewport;
  const zoom = viewport?.scale || 1;
  const left = viewport?.pageLeft || 0;
  const maxLeft = Math.max(0, document.documentElement.scrollWidth - (viewport?.width || innerWidth));
  const tolerance = 4 / zoom;
  const atFit = stage.classList.contains('fitGestures');
  gesture = {
    x: p.screenX, y: p.screenY, startClientX: p.clientX, startClientY: p.clientY, time: performance.now(), atFit,
    basePage: turn?.goal === 1 ? turn.number : view.number,
    physicalWidth: Math.min(view.paper.getBoundingClientRect().width, viewport?.width || innerWidth) * zoom,
    canGoBack: atFit || left <= tolerance,
    canGoForward: atFit || left >= maxLeft - tolerance
  };
}, { passive: true });

stage.addEventListener('touchmove', event => {
  const g = gesture;
  if (!g || event.touches.length !== 1) return;
  const p = event.touches[0], dx = p.screenX - g.x, dy = p.screenY - g.y, now = performance.now();
  if (!g.locked) {
    if (selectedOffsets() || now - g.time >= 420 || Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
      gesture = null;
      return;
    }
    if (Math.abs(dx) < 9 || Math.abs(dx) < Math.abs(dy) * 1.35) return;
    const dir = dx < 0 ? 1 : -1;
    // On a slow swipe the first move can be below our slop. Later moves may
    // be non-cancelable even when CSS has reserved horizontal motion for us.
    if ((!event.cancelable && !g.atFit) || dir > 0 && !g.canGoForward || dir < 0 && !g.canGoBack ||
        g.basePage + dir < 1 || g.basePage + dir > book.numPages) {
      gesture = null;
      return;
    }
    g.locked = true;
    g.dir = dir;
    g.lastX = g.x;
    g.lastTime = g.time;
    goToPage(g.basePage + dir, g);
  }
  if (!turn?.manual) return;
  if (event.cancelable && !g.atFit) event.preventDefault();
  g.speed = -g.dir * (p.screenX - g.lastX) / Math.max(1, now - g.lastTime);
  g.lastX = p.screenX;
  g.lastTime = now;
  const t = turn;
  t.requested = clamp(-g.dir * dx / Math.max(1, g.physicalWidth));
  t.clientX = p.clientX;
  t.clientY = p.clientY;
  if (!t.dragFrame) {
    t.dragFrame = requestAnimationFrame(() => {
      t.dragFrame = 0;
      if (turn === t && t.goal === null && t.renderer) drawCurl(t, t.requested);
    });
  }
}, { passive: false });

stage.addEventListener('touchcancel', () => {
  if (gesture?.locked && turn?.manual) settle(turn, 0);
  gesture = null;
});
stage.addEventListener('touchend', event => {
  if (!gesture || event.touches.length || !event.changedTouches.length) return;
  const p = event.changedTouches[0], g = gesture;
  gesture = null;
  const dx = p.screenX - g.x, dy = p.screenY - g.y, now = performance.now();
  if (g.locked && turn?.manual) {
    const distance = -g.dir * dx / Math.max(1, g.physicalWidth);
    turn.clientX = p.clientX;
    turn.clientY = p.clientY;
    turn.requested = clamp(distance);
    const movingForward = now - g.lastTime < 130 && g.speed > .62;
    const returning = now - g.lastTime < 110 && g.speed < -.45;
    blockTapUntil = Date.now() + 600;
    settle(turn, !returning && (distance >= .34 || distance >= .13 && movingForward) ? 1 : 0);
  } else if (now - g.time >= 450 || Math.abs(dy) > 12 || Math.abs(dx) > 12) {
    blockTapUntil = Date.now() + 450;
  }
}, { passive: true });

passwordForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!unlock || !passwordField.value) return;
  const submit = unlock, value = passwordField.value;
  unlock = null;
  passwordField.value = '';
  passwordForm.hidden = true;
  tell('Открываем книгу…');
  submit(value);
});

function layoutChanged() {
  const area = pageArea();
  if (!book || (area.width === widthAtRender && area.height === heightAtRender)) return;
  fitDuringResize(view, area);
  fitDuringResize(preparedJob?.state, area);
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const current = pageArea();
    if (current.width !== widthAtRender || current.height !== heightAtRender) { interruptDrag(); showPage(false); }
  }, 90);
}
window.addEventListener('resize', layoutChanged);
if (typeof ResizeObserver === 'function') new ResizeObserver(layoutChanged).observe(stage);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { dismissWordTranslation(); interruptDrag(); }
});

function localSource() {
  const native = window.ReaderBridge;
  if (!native || typeof native.fileLength !== 'function') {
    return { url: window.ReaderBridge.documentUrl(token) };
  }
  const size = Number(native.fileLength(token));
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Empty or unavailable local PDF');
  const blockSize = 96 * 1024;
  function readBlock(start, count) {
    const encoded = native.readRangeBase64(token, start, count);
    if (!encoded) throw new Error('Could not read the selected document');
    const raw = atob(encoded);
    if (raw.length !== count) throw new Error('Incomplete document range');
    const block = new Uint8Array(count);
    for (let i = 0; i < count; i++) block[i] = raw.charCodeAt(i);
    return block;
  }
  if (size <= blockSize) return { data: readBlock(0, size) };
  class PrivateRanges extends pdfjs.PDFDataRangeTransport {
    aborted = false;
    requestDataRange(begin, end) {
      // The WebView bridge is synchronous. Release the renderer between blocks,
      // and assemble just the range requested by PDF.js.
      const read = async () => {
        const output = new Uint8Array(end - begin);
        for (let offset = begin; offset < end; offset += blockSize) {
          await new Promise(resolve => setTimeout(resolve, 0));
          if (this.aborted) return;
          const count = Math.min(end - offset, blockSize);
          output.set(readBlock(offset, count), offset - begin);
        }
        if (!this.aborted) this.onDataRange(begin, output);
      };
      read().catch(error => {
        this.aborted = true;
        if (opening) opening.destroy().catch(() => {});
        showFailure('Не удалось дочитать файл. Откройте книгу ещё раз.', error);
      });
    }
    abort() { this.aborted = true; }
  }
  return { range: new PrivateRanges(size, readBlock(0, blockSize)) };
}

async function openBook() {
  try {
    pdfjs = await import('../pdfjs/pdf.mjs');
    // Load the packaged parser into the WebView's own, intercepted document origin.
    // A worker's independent requests can otherwise go past WebViewClient.
    if (window.ReaderBridge && typeof window.ReaderBridge.fileLength === 'function') {
      globalThis.pdfjsWorker = await import('../pdfjs/pdf.worker.mjs');
    }
  } catch (error) {
    showFailure('Не удалось запустить просмотр PDF. Обновите Telegram и браузер на устройстве.', error);
    return;
  }
  try {
    if (window.polyaPdfPage.closed) return;
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('../pdfjs/pdf.worker.mjs', location.href).href;
    const assets = new URL('../pdfjs/', location.href).href;
    opening = pdfjs.getDocument({
      ...localSource(),
      cMapUrl: assets + 'cmaps/', cMapPacked: true, standardFontDataUrl: assets + 'standard_fonts/',
      wasmUrl: assets + 'wasm/', iccUrl: assets + 'iccs/', enableXfa: false,
      isEvalSupported: false, useWorkerFetch: false, disableWorkerRendering: true,
      disableStream: true, disableAutoFetch: true, rangeChunkSize: 96 * 1024
    });
    opening.onPassword = (submit, reason) => {
      unlock = submit;
      tell(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD ? 'Пароль не подошёл. Попробуйте ещё раз.' : 'Книга защищена паролем.');
      passwordForm.hidden = false;
      passwordField.focus();
    };
    book = await opening.promise;
    if (window.polyaPdfPage.closed) return;
    desiredPage = Math.min(book.numPages, desiredPage);
    await showPage(true);
  } catch (error) {
    showFailure('Не удалось открыть PDF. Проверьте, что файл целиком сохранился на устройстве.', error);
  }
}

openBook();
