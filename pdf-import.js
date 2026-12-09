import {action} from './sheets.js?app=02d6d3f7766ae2a8';

// Original PDF pages and reflowed text anchors use different coordinates.
export function importReaderState(state, format) {
  const scoped = Object.create(state);
  scoped.getProgress = id => {
    const saved = state.getProgress(id);
    if (!saved) return null;
    return (saved.format || 'pdf') === format ? saved : saved.positions?.[format] || null;
  };
  scoped.setProgress = (id, patch) => {
    const saved = state.getProgress(id);
    const positions = {...saved?.positions};
    if (saved && !saved.format) positions.pdf = {page:saved.page, total:saved.total};
    const place = {...positions[format], ...patch};
    positions[format] = place;
    return state.setProgress(id, {anchor:null, chapter:null, ...place, format, positions});
  };
  return scoped;
}

export async function prepareImport({file, previousBook, state, sheets, open, toast}) {
  const sheet = sheets.show('Подготовка PDF');
  const status = document.createElement('p');
  status.setAttribute('role','status');
  status.textContent = 'Читаем файл…';
  const meter = document.createElement('progress');
  meter.className = 'pdf-import-progress';
  meter.setAttribute('aria-label','Подготовка страниц');
  const abort = new AbortController();
  const savingFile = new AbortController();
  const {signal} = abort;
  let identified, ocr, totalPages, saving = false;
  sheet.closed.then(() => { abort.abort(); savingFile.abort(); });
  sheet.inner.append(status, meter);

  async function finish(result, format) {
    if (saving || !sheet.dialog.open) return;
    saving = true;
    original.disabled = true;
    status.textContent = 'Сохраняем книгу…';
    try {
      const book = await state.importPdf(file, identified, result, savingFile.signal);
      if (!sheet.dialog.open) return false;
      sheet.dismiss();
      await open(book, format);
      return true;
    } catch (error) {
      if (sheet.dialog.open) { sheet.dismiss(); toast(error.message); }
    }
  }
  const original = action(sheet.inner, 'Открыть исходный PDF', () => {
    abort.abort();
    void finish({pageCount:totalPages}, 'pdf');
  });
  original.hidden = true;

  function requestPassword(incorrect) {
    signal.throwIfAborted();
    status.textContent = incorrect ? 'Пароль не подошёл. Попробуй ещё раз.' : 'Для этой книги нужен пароль.';
    meter.hidden = true;
    original.hidden = false;
    const form = document.createElement('form');
    const label = document.createElement('label');
    label.textContent = 'Пароль PDF';
    const input = document.createElement('input');
    input.type = 'password'; input.autocomplete = 'off'; input.required = true;
    const note = document.createElement('p');
    note.className = 'sheet-hint';
    note.textContent = 'Текст для чтения сохранится на этом устройстве и будет открываться без пароля.';
    const button = document.createElement('button');
    button.className = 'sheet-button primary'; button.textContent = 'Продолжить';
    label.append(input); form.append(label, note, button);
    original.before(form); input.focus();
    return new Promise((resolve, reject) => {
      const cancel = () => { form.remove(); reject(new DOMException('Отменено','AbortError')); };
      signal.addEventListener('abort',cancel,{once:true});
      form.onsubmit = event => {
        event.preventDefault();
        const password = input.value; input.value = '';
        form.remove(); meter.hidden = false;
        signal.removeEventListener('abort', cancel); resolve(password);
      };
    });
  }

  try {
    if (previousBook) {
      file = await state.importFile(previousBook.id);
      identified = {id:previousBook.id, book:previousBook};
    } else identified = await state.identifyImport(file, signal);
    signal.throwIfAborted();
    if (identified.book?.hasText) { await finish(null, 'text'); return; }
    const {convertPdfToText} = await import('./pdf-import-text.js?app=02d6d3f7766ae2a8');
    const result = await convertPdfToText(file, {
      signal, title:identified.book?.title || file.name?.replace(/\.pdf$/iu, ''), requestPassword,
      onProgress(done, total) {
        totalPages = total; meter.max = total; meter.value = done;
        status.textContent = 'Готовим текст · ' + done + ' из ' + total;
        original.hidden = false;
      },
      async recognizePage(page, {pageNumber}) {
        status.textContent = 'Распознаём страницу ' + pageNumber + ' из ' + totalPages;
        const {createPdfOcr} = await import('./pdf-import-ocr.js?app=02d6d3f7766ae2a8');
        signal.throwIfAborted();
        ocr ||= createPdfOcr({signal});
        return ocr.recognize(page);
      }
    });
    signal.throwIfAborted();
    // Missing OCR assets are retryable. Saving the partial text would freeze
    // its original-page links and later shift highlights when OCR succeeds.
    const ocrUnavailable = result.ocrUnavailablePages > 0 || result.reason === 'ocr-unavailable';
    const conversion = ocrUnavailable ? {pageCount:result.pageCount} : result;
    const format = conversion.stories?.length ? 'text' : 'pdf';
    const opened = await finish(conversion, format);
    if (opened && format === 'pdf') toast(ocrUnavailable
      ? 'Открыли исходный PDF. Чтобы повторить распознавание, выбери «Распознать текст» в настройках.'
      : 'Открыли исходную вёрстку, чтобы сохранить содержимое страниц.');
  } catch (error) {
    if (signal.aborted || !sheet.dialog.open) return;
    if (error.name === 'PasswordException') { await finish(null, 'pdf'); return; }
    sheet.dismiss();
    toast(['InvalidPDFException','UnknownErrorException'].includes(error.name)
      ? 'Не удалось прочитать PDF. Проверь, что файл открывается в другой читалке.' : error.message);
  } finally { await ocr?.close(); }
}
