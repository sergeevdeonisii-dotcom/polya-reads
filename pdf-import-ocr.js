// The pinned Tesseract.js 6 worker is driven directly so cancellation can also
// terminate it while the WASM or languages are still loading.
const assets = new URL('./assets/ocr/', import.meta.url);
const languages = 'eng+rus';

function abortError() {
  return new DOMException('Распознавание отменено.', 'AbortError');
}

function paragraphsFromScan(data) {
  if (!data || data.confidence < 58 || !data.text) return null;
  const paragraphs = data.text.trim().split(/\n\s*\n/).map(paragraph => paragraph
    .replace(/\u00ad\s*\n\s*/g, '')
    .replace(/(\p{Ll})-\n\s*(\p{Ll})/gu, '$1$2')
    .replace(/\s+/gu, ' ').trim()).filter(Boolean);
  return paragraphs.some(paragraph => /\p{L}{2}/u.test(paragraph)) ? paragraphs : null;
}

export function createPdfOcr({signal} = {}) {
  let closed = false, worker, ready, sequence = 0, renderTask;
  const pending = new Map();

  function stop(reason) {
    closed = true;
    signal?.removeEventListener('abort', close);
    renderTask?.cancel();
    worker?.terminate();
    worker = null;
    for (const job of pending.values()) {
      clearTimeout(job.timer);
      job.reject(reason);
    }
    pending.clear();
  }

  function close() { stop(abortError()); }

  signal?.addEventListener('abort', close, {once:true});
  if (signal?.aborted) close();

  function command(action, payload, transfer = []) {
    if (closed) return Promise.reject(abortError());
    const jobId = String(++sequence);
    return new Promise((resolve, reject) => {
      const job = {resolve, reject, timer:null};
      job.keepAlive = () => {
        clearTimeout(job.timer);
        job.timer = setTimeout(() => stop(Error('Распознавание страницы прервалось.')), 120000);
      };
      pending.set(jobId, job);
      job.keepAlive();
      try { worker.postMessage({workerId:'pdf-import', jobId, action, payload}, transfer); }
      catch (error) { stop(error); }
    });
  }

  async function start() {
    worker = new Worker(new URL('worker.min.js', assets));
    worker.onerror = () => stop(Error('Не удалось запустить распознавание текста.'));
    worker.onmessageerror = worker.onerror;
    worker.onmessage = ({data}) => {
      const job = pending.get(data.jobId);
      if (!job) return;
      if (data.status === 'progress') { job.keepAlive(); return; }
      clearTimeout(job.timer);
      pending.delete(data.jobId);
      if (data.status === 'resolve') job.resolve(data.data);
      else job.reject(Error(String(data.data || 'Не удалось распознать текст.')));
    };
    await command('load', {options:{lstmOnly:true, corePath:assets.href}});
    // The app's offline cache owns the model files. Do not duplicate them in
    // Tesseract's IndexedDB or mix them with models from another application.
    await command('loadLanguage', {langs:languages, options:{
      langPath:assets.href, lstmOnly:true, gzip:true, cacheMethod:'none'
    }});
    await command('initialize', {langs:languages, oem:1, config:{}});
  }

  async function recognize(page) {
    if (closed) throw abortError();
    ready ??= start();
    await ready;
    if (closed) throw abortError();
    const natural = page.getViewport({scale:1});
    // Scale text up while keeping one decoded page within mobile canvas limits.
    const scale = Math.min(2.5, 2400 / Math.max(natural.width, natural.height),
      Math.sqrt(4000000 / (natural.width * natural.height)));
    const viewport = page.getViewport({scale});
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    try {
      renderTask = page.render({canvasContext:canvas.getContext('2d', {alpha:false}), viewport, background:'#fff'});
      await renderTask.promise;
      renderTask = null;
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      if (closed) throw abortError();
      if (!blob) throw Error('Не удалось подготовить изображение страницы.');
      const buffer = await blob.arrayBuffer();
      const data = await command('recognize', {image:new Uint8Array(buffer),
        options:{tessedit_pageseg_mode:'3'}, output:{text:true}}, [buffer]);
      return paragraphsFromScan(data);
    } catch (error) {
      if (signal?.aborted) throw abortError();
      throw error;
    } finally {
      renderTask = null;
      canvas.width = canvas.height = 0;
    }
  }

  return {recognize, close};
}
