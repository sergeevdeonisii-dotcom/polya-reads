// The same single-thread Bergamot model used by the Android app runs in a
// dedicated worker. Model files are fetched only on the first free translation.
const files = new URL('./assets/translation/', import.meta.url);
const pair = { from: 'en', to: 'ru' };
const idleMs = 90000;
const timeoutMs = 120000;
let engine = null;
let queue = Promise.resolve();
let idleTimer;

class TranslationEngine {
  constructor() {
    this.worker = new Worker(new URL('web-worker.js', files));
    this.fetches = new AbortController();
    this.pending = new Map();
    this.sequence = 0;
    this.worker.onmessage = ({ data }) => {
      const request = this.pending.get(data.id);
      if (!request) return;
      this.pending.delete(data.id);
      if (data.error) request.reject(new Error('Не удалось выполнить перевод на устройстве.'));
      else request.resolve(data.result);
    };
    this.worker.onerror = () => this.close();
    this.worker.onmessageerror = () => this.close();
  }

  close() {
    this.fetches.abort();
    this.worker.terminate();
    const error = new Error('Переводчик остановлен. Повтори попытку.');
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
    if (engine === this) engine = null;
  }

  call(name, args, transfer = []) {
    return new Promise((resolve, reject) => {
      if (this.fetches.signal.aborted) {
        reject(new Error('Переводчик остановлен. Повтори попытку.'));
        return;
      }
      const id = ++this.sequence;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, name, args }, transfer);
    });
  }

  async load() {
    await this.call('initialize', [{ useNativeIntGemm: false, cacheSize: 0 }]);
    const [model, shortlist, vocab] = await Promise.all(['model.bin', 'lex.bin', 'vocab.bin'].map(async name => {
      const file = await fetch(new URL(name, files), { signal: this.fetches.signal });
      if (!file.ok) throw new Error('Не удалось загрузить модель перевода. Проверь подключение.');
      return file.arrayBuffer();
    }));
    await this.call('loadTranslationModel', [pair, { model, shortlist, vocabs: [vocab] }], [model, shortlist, vocab]);
    this.loaded = true;
  }

  async translate(text) {
    if (!this.loaded) await this.load();
    const [result] = await this.call('translate', [{ models: [pair], texts: [{ text, html: false, qualityScores: false }] }]);
    if (!result?.target?.text?.trim()) throw new Error('Переводчик вернул пустой ответ.');
    return result.target.text.trim();
  }
}

async function run(text) {
  clearTimeout(idleTimer);
  if (!globalThis.Worker || !globalThis.WebAssembly) {
    throw new Error('Этот браузер не поддерживает локальный перевод предложений.');
  }
  const active = engine ?? (engine = new TranslationEngine());
  let timeout;
  try {
    return await Promise.race([
      active.translate(text),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Перевод занял слишком много времени. Попробуй более короткий отрывок.')), timeoutMs);
      })
    ]);
  } catch (error) {
    active.close();
    if (error instanceof Error && /[А-Яа-я]/.test(error.message)) throw error;
    throw new Error('Не удалось загрузить или запустить локальный переводчик. Проверь подключение и повтори попытку.');
  } finally {
    clearTimeout(timeout);
    if (engine === active) idleTimer = setTimeout(() => active.close(), idleMs);
  }
}

export function inferTranslation(text) {
  const result = queue.then(() => run(text));
  queue = result.catch(() => {});
  return result;
}
