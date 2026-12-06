// The web frame runs the same PDF.js document, text layer and curl as the APK.
// Only this parent owns the personal dictionary, reading position and marks.
const sessions = new WeakMap();
window.polyaPdfConnect = (child, key) => {
  const session = sessions.get(child);
  return session?.key === key ? session.bridge : null;
};

const colors = new Set(['yellow', 'green', 'blue', 'pink', 'purple']);
const themes = new Set(['day', 'evening', 'night']);
const modes = new Set(['read', 'marker', 'dictionary', 'erase']);

function paintRange(marks, start, end, color) {
  const result = [];
  for (const mark of marks) {
    if (mark.end <= start || mark.start >= end) result.push(mark);
    else {
      if (mark.start < start) result.push({...mark, end: start});
      if (mark.end > end) result.push({...mark, start: end});
    }
  }
  if (color !== 'erase') result.push({start, end, color});
  result.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const mark of result) {
    const last = merged.at(-1);
    if (last && last.color === mark.color && last.end === mark.start) {
      merged[merged.length - 1] = {...last, end: mark.end};
    } else merged.push(mark);
  }
  return merged;
}

export async function openPdf(host, book, ctx) {
  const frame = document.createElement('iframe');
  frame.title = book.title;
  frame.className = 'pdf-document';
  frame.allow = 'clipboard-write';
  frame.style.cssText = 'display:block;border:0;height:100%;width:100%;min-height:0;background:transparent';
  const key = crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
  const progress = ctx.initialPosition ?? ctx.state.getProgress(book.id);
  let page = Math.max(1, Number(progress?.page ?? progress) || Number(book.startPage) || 1);
  let total = 0, closed = false, disposedUrl, started = false, pendingPage, progressWarning = false;
  let theme = themes.has(ctx.theme) ? ctx.theme : 'day';
  let mode = 'read', color = 'yellow', requestedZoom = 1;
  const api = () => closed ? null : frame.contentWindow?.reader;
  const frameApi = () => closed ? null : frame.contentWindow?.polyaPdfPage;
  const wordsAt = n => ctx.state.getWords().filter(entry => [entry, ...(entry.sources || [])]
    .some(source => source.bookId === book.id && Number(source.page) === n)).map(entry => entry.word);

  function destroy() {
    if (closed) return;
    closed = true;
    ctx.signal?.removeEventListener('abort', destroy);
    if (frame.contentWindow) {
      sessions.delete(frame.contentWindow);
      frame.contentWindow.polyaPdfPage?.close();
    }
    frame.remove();
    if (disposedUrl) URL.revokeObjectURL(disposedUrl);
  }

  let source = book.url;
  if (book.blob instanceof Blob) source = disposedUrl = URL.createObjectURL(book.blob);
  else if (!source && typeof ctx.state.importUrl === 'function') source = disposedUrl = await ctx.state.importUrl(book.id);
  else if (typeof source === 'string' && source.startsWith('blob:')) disposedUrl = source;
  if (!source || ctx.signal?.aborted) {
    destroy();
    throw new Error(ctx.signal?.aborted ? 'Читалка закрыта.' : 'Файл PDF недоступен. Добавьте его с устройства ещё раз.');
  }
  const url = new URL(source, document.baseURI);
  if (!['https:', 'http:', 'blob:'].includes(url.protocol) || url.origin !== location.origin) {
    destroy();
    throw new Error('Для чтения выберите PDF с этой полки или с устройства.');
  }

  function modifyMark(n, start, end, shade) {
    if (closed || page !== n || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 ||
      end <= start || (shade !== 'erase' && !colors.has(shade))) return;
    try {
      const marks = paintRange(ctx.state.getMarks(book.id, n) || [], start, end, shade);
      ctx.state.setMarks(book.id, n, marks);
      api()?.setAnnotations(n, marks);
    } catch { ctx.toast('Не удалось сохранить выделение. Проверьте свободное место.'); }
  }

  async function study(text, sentence, n, kind, quick, request, mark) {
    if (closed || page !== n) return;
    try {
      const translation = await ctx.studySelection({text, sentence, page: n, book, kind, quick, mark});
      if (closed || n !== page) return;
      if (quick) api()?.showWordTranslation(request, translation || '');
      api()?.setSavedWords(n, wordsAt(n));
    } catch {
      if (closed || n !== page) return;
      if (quick) api()?.showWordTranslation(request, '');
      else ctx.toast('Не удалось получить перевод.');
    }
  }

  const bridge = {
    documentUrl: () => url.href,
    readingTheme: () => theme,
    pageInk: (_, n) => JSON.stringify({words: wordsAt(n), annotations: ctx.state.getMarks(book.id, n) || []}),
    onPageChanged(_, n, count) {
      if (closed) return;
      const changed = !started || page !== n || total !== count;
      page = n;
      total = count;
      if (changed) {
        try { ctx.state.setProgress(book.id, {page, total}); }
        catch {
          if (!progressWarning) ctx.toast('Позиция чтения не сохранилась. Проверьте свободное место.');
          progressWarning = true;
        }
        ctx.onPage?.(page, total);
      }
      if (!started) {
        started = true;
        api()?.setReaderTool(mode, color, false);
        api()?.setReadingTheme(theme);
        frameApi()?.setZoom(requestedZoom);
        if (pendingPage != null && pendingPage !== n) api()?.goToPage(pendingPage);
        pendingPage = null;
      }
    },
    onWordSelected: (_, text, sentence, n) => study(text, sentence, n, 'word', false),
    onPhraseSelected: (_, text, sentence, n) => study(text, sentence, n, 'phrase', false),
    onQuickWord: (_, text, sentence, n, request) => study(text, sentence, n, 'word', true, request),
    onQuickMark: (_, n, from, to, shade) => modifyMark(n, from, to, shade),
    onAnnotationTarget(_, text, sentence, n, from, to, sentenceStart, sentenceEnd) {
      const kind = /\S\s+\S/u.test(text) ? 'phrase' : 'word';
      study(text, sentence, n, kind, false, undefined, {
        paint: (shade, wholeSentence = false) => modifyMark(n,
          wholeSentence ? sentenceStart : from, wholeSentence ? sentenceEnd : to, shade)
      });
    },
    onPaperColor(_, id, rgb) {
      if (themes.has(id) && Number.isInteger(rgb)) frame.style.backgroundColor = '#' + rgb.toString(16).padStart(6, '0');
    },
    onError(_, message, status) {
      if (closed) return;
      if (!started && !book.imported && ctx.onOpenError) {
        ctx.onOpenError(Object.assign(new Error(message), {status}));
      } else {
        ctx.toast(message);
      }
    },
    zoomChanged(value) { requestedZoom = value; ctx.onZoom?.(value); }
  };
  host.replaceChildren(frame);
  sessions.set(frame.contentWindow, {key, bridge});
  ctx.signal?.addEventListener('abort', destroy, {once: true});
  const entry = new URL('assets/reader/mini.html', document.baseURI);
  entry.search = new URLSearchParams({doc: key, page, theme,
    mobile: book.mobileEdition ? '1' : '0', originalStoryOffsets: book.originalStoryOffsets ? '1' : '0'});
  frame.src = entry.href;

  function goTo(n) {
    if (!Number.isFinite(Number(n))) return;
    if (started) api()?.goToPage(n);
    else pendingPage = Math.max(1, Math.floor(n));
  }
  function setZoom(value) {
    const factor = Number(value);
    if (!Number.isFinite(factor)) return;
    requestedZoom = Math.max(1, Math.min(4, factor));
    frameApi()?.setZoom(requestedZoom);
  }
  return {
    next() { if (started) api()?.nextPage(); else goTo((pendingPage ?? page) + 1); },
    prev() { if (started) api()?.previousPage(); else goTo((pendingPage ?? page) - 1); },
    goTo, destroy, getZoom: () => requestedZoom, setZoom, fit: () => setZoom(1),
    getContents: () => frameApi()?.getContents() || Promise.resolve([]),
    setTool(value, shade, applyExisting = false) {
      if (modes.has(value)) mode = value;
      if (colors.has(shade)) color = shade;
      api()?.setReaderTool(mode, color, applyExisting);
    },
    setTheme(value) {
      if (!themes.has(value)) return;
      theme = value;
      api()?.setReadingTheme(theme);
    },
    back: () => frameApi()?.back() || false
  };
}
