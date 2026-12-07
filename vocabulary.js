import { key, loadSection, matching, quantity, sections } from './lexicon.js?app=35d632136e773e42';

const stylesheet = new URL('./vocabulary.css', import.meta.url).href;
if (!Array.from(document.styleSheets).some(sheet => sheet.href === stylesheet)) {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = stylesheet;
  document.head.append(link);
}

function node(tag, name, text) {
  const element = document.createElement(tag);
  if (name) element.className = name;
  if (text != null) element.textContent = text;
  return element;
}

function button(text, name, act) {
  const element = node('button', name, text);
  element.type = 'button';
  element.addEventListener('click', act);
  return element;
}

function tabs(names, selected, select) {
  const group = node('div', 'voc-tabs');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'Раздел словаря');
  names.forEach((name, i) => {
    const option = button(name, 'voc-tab', () => select(i));
    option.setAttribute('aria-pressed', String(i === selected));
    group.append(option);
  });
  return group;
}

function deckGroups(words) {
  const result = new Map();
  for (const word of words) {
    const deck = word.deckNumber || 1;
    if (!result.has(deck)) result.set(deck, []);
    result.get(deck).push(word);
  }
  return Array.from(result, ([id, entries]) => ({
    id, words: entries.sort((a, b) => a.createdAt - b.createdAt)
  })).sort((a, b) => a.id - b.id);
}

function sourceName(source) {
  const title = source.bookTitle || (source.bookId ? 'Книга' : '');
  return source.bookId && source.page ? title + ', стр. ' + source.page : title;
}

function exportEntries(records, phrase) {
  const cell = value => {
    const clean = String(value ?? '').replace(/[\r\n\t]+/g, ' ');
    return /^[\s]*[=+@-]/.test(clean) ? "'" + clean : clean;
  };
  const rows = phrase ? [['Словосочетание', 'Перевод', 'Контекст', 'Книга', 'Страница']]
    : [['Слово', 'Перевод', 'Контекст', 'Книга', 'Страница', 'Колода']];
  for (const item of records) {
    const row = [phrase ? item.english : item.word, phrase ? item.russian : item.translation,
      item.context, item.bookTitle, item.page];
    if (!phrase) row.push(item.deckNumber);
    rows.push(row);
  }
  const blob = new Blob(['\uFEFF', rows.map(row => row.map(cell).join('\t')).join('\r\n')], {type:'text/tab-separated-values;charset=utf-8'});
  const url = URL.createObjectURL(blob);
  const anchor = node('a');
  anchor.href = url;
  anchor.download = phrase ? 'Polya-Phrases.tsv' : 'Polya-Words.tsv';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function openVocabulary(host, ctx, section = 'words') {
  const state = ctx.state;
  const root = node('section', 'voc-root');
  host.replaceChildren(root);
  let page = section === 'study' ? 'decks' : ['words', 'phrases', 'lexicon'].includes(section) ? section : 'words';
  let personalTab = page === 'phrases' ? 'phrases' : 'words';
  let referenceTab = 0, groupId = null, reference = null, query = '';
  let summary, list, search, footer, overlay, returnFocus;
  let review, previousPage, generation = 0, observer, dead = false;
  let scrollY = 0, limit = 45;
  const compiled = new Map();
  const words = () => state.getWords();
  const phrases = () => state.getPhrases();
  const notify = message => ctx.toast?.(message);

  function closeModal(restore = true) {
    if (!overlay) return;
    const previous = overlay;
    overlay = null;
    previous.close();
    previous.remove();
    if (restore && returnFocus?.isConnected) returnFocus.focus({preventScroll:true});
  }

  function sheet(title) {
    const active = overlay ? returnFocus : document.activeElement;
    closeModal(false);
    returnFocus = active;
    const dialog = node('dialog', 'voc-modal');
    const header = node('div', 'voc-modal-header');
    const heading = node('h2', '', title);
    header.append(heading);
    const close = button('×', 'voc-dismiss', () => closeModal());
    close.setAttribute('aria-label', 'Закрыть');
    header.append(close);
    dialog.setAttribute('aria-label', title);
    dialog.append(header);
    const content = node('div', 'voc-modal-body');
    dialog.append(content);
    dialog.addEventListener('cancel', event => { event.preventDefault(); closeModal(); });
    dialog.addEventListener('click', event => { if (event.target === dialog) closeModal(); });
    root.append(dialog);
    overlay = dialog;
    dialog.showModal();
    return content;
  }

  function goSource(source) {
    const book = ctx.books?.find(b => b.id === source.bookId);
    if (!book) { notify('Этой книги больше нет на полке'); return; }
    closeModal(false);
    const position = {...source.position, page: source.page || source.position?.page || 1};
    for (const field of ['chapter','offset','start','end']) {
      if (Number.isInteger(source[field])) position[field] = source[field];
    }
    ctx.openBook(book, position);
  }

  function showSource(body, source) {
    const name = sourceName(source);
    if (source.context) body.append(node('blockquote', 'voc-source-context', source.context));
    if (source.bookId && name) body.append(button(name + ' ›', 'voc-text-button', () => goSource(source)));
    else if (name) body.append(node('div', 'voc-muted', name));
  }

  function row(term, translation, context, location, open, quick) {
    const wrapper = node('article', 'voc-row');
    const main = button('', 'voc-row-body', open);
    main.append(node('span', 'voc-term', term));
    if (translation) main.append(node('span', 'voc-translation', translation));
    if (context) main.append(node('span', 'voc-context', context));
    if (location) main.append(node('span', 'voc-source', location));
    wrapper.append(main);
    if (quick) wrapper.append(quick);
    return wrapper;
  }

  function groupRow(title, count, detail, open) {
    const element = button('', 'voc-group', open);
    element.append(node('span', 'voc-group-title', title), node('span', 'voc-group-count', count), node('span', 'voc-chevron', '›'));
    if (detail) element.append(node('span', 'voc-group-detail', detail));
    return element;
  }

  function detailWord(item) {
    const body = sheet(item.word);
    body.append(node('div', 'voc-muted', 'Колода ' + (item.deckNumber || 1)));
    if (item.translation) body.append(node('p', 'voc-translation', item.translation));
    body.append(button('Открыть карточку', 'voc-strong', () => startReview(item.deckNumber || 1, item.id)),
      button(item.translation ? 'Изменить перевод' : 'Добавить перевод', 'voc-text-button', () => editRecord(item, false)));
    const sources = item.sources?.length ? item.sources : [item];
    for (const source of sources) showSource(body, source);
    body.append(button('Удалить запись', 'voc-text-button voc-muted', () => confirmRemoval(item, false)));
  }

  function confirmRemoval(item, phrase) {
    const title = phrase ? item.english : item.word;
    const body = sheet('Удалить запись?');
    body.append(node('p', 'voc-context', title));
    body.append(button('Удалить', 'voc-strong', () => {
      if (phrase) state.deletePhrase(item.id);
        else {
          state.deleteWord(item.id);
          const progress = state.getPref('review.progress', {});
          if (Object.prototype.hasOwnProperty.call(progress, item.id)) {
            delete progress[item.id];
            state.setPref('review.progress', progress);
          }
        }
      closeModal();
      refresh();
    }), button('Отмена', 'voc-text-button', () => phrase ? editRecord(item, true) : detailWord(item)));
  }

  function editorField(form, caption, value, required, multiline) {
    const label = node('label', 'voc-field', caption);
    const field = node(multiline ? 'textarea' : 'input');
    field.value = value || '';
    field.required = required;
    field.maxLength = 4000;
    label.append(field);
    form.append(label);
    return field;
  }

  function editRecord(item, phrase) {
    const title = phrase ? (item ? 'Изменить словосочетание' : 'Новое словосочетание') : item ? item.word : 'Новое слово';
    const body = sheet(title);
    const form = node('form', 'voc-form');
    const term = (!item || phrase) && editorField(form, phrase ? 'Словосочетание' : 'Слово', item?.english, true, phrase);
    const translation = editorField(form, 'Перевод', phrase ? item?.russian : item?.translation, phrase, true);
    const error = node('p', 'voc-error');
    error.setAttribute('role', 'alert');
    form.append(error);
    const save = node('button', 'voc-strong', 'Сохранить');
    save.type = 'submit';
    form.append(save);
    body.append(form);
    if (phrase && item) {
      for (const source of item.sources?.length ? item.sources : [item]) showSource(body, source);
      body.append(button('Удалить запись', 'voc-text-button voc-muted', () => confirmRemoval(item, true)));
    }
    form.addEventListener('submit', event => {
      event.preventDefault();
      const english = term ? term.value.trim() : item.word;
      const russian = translation.value.trim();
      if (!english || (phrase && !russian)) { error.textContent = 'Заполните оба поля'; return; }
      if (item && !(phrase ? phrases() : words()).some(entry => entry.id === item.id)) {
        closeModal(); refresh(); notify('Эта запись уже удалена'); return;
      }
      if (phrase && phrases().some(p => p.id !== item?.id && key(p.english) === key(english) && key(p.russian) === key(russian))) {
        error.textContent = 'Такая запись уже есть'; return;
      }
      try {
        const saved = phrase ? state.savePhrase({id:item?.id, english, russian}) : state.saveWord({id:item?.id, word:english, translation:russian});
        closeModal();
        refresh();
        if (item && !phrase) detailWord(saved);
      } catch {
        error.textContent = 'Не удалось сохранить запись';
      }
    });
  }

  function referenceEntry(entry) {
    const body = sheet(entry.term);
    body.append(node('p', 'voc-translation', entry.translation));
    if (entry.context) body.append(node('p', 'voc-context', entry.context));
    if (referenceTab !== 0) {
      const saved = phrases().some(p => key(p.english) === entry.englishKey && key(p.russian) === entry.russianKey);
      const add = button(saved ? 'Уже в словосочетаниях' : 'В словосочетания', 'voc-text-button', () => {
        try {
          state.savePhrase({english:entry.term, russian:entry.translation, context:entry.context, bookTitle:'Базовый словарь'});
        } catch (error) {
          notify(error.message || 'Не удалось сохранить словосочетание');
          return;
        }
        add.disabled = true;
        add.textContent = 'Уже в словосочетаниях';
        notify('Сохранено в словосочетания');
      });
      add.disabled = saved;
      body.append(add);
    }
    if (referenceTab !== 1) {
      let existing = words().find(w => key(w.word) === entry.englishKey);
      const action = button(existing ? 'Открыть карточку' : referenceTab ? 'В карточки' : 'В мои слова', 'voc-strong', () => {
        if (existing) { startReview(existing.deckNumber || 1, existing.id); return; }
        existing = saveReferenceWord(entry);
        if (!existing) return;
        action.textContent = 'Открыть карточку';
        refresh();
      });
      body.append(action);
    }
  }

  function saveReferenceWord(entry) {
    try {
      const saved = state.saveWord({word:entry.term, translation:entry.translation, context:entry.context, bookTitle:'Базовый словарь'});
      notify('Сохранено в колоду ' + (saved.deckNumber || 1));
      return saved;
    } catch (error) {
      notify(error.message || 'Не удалось сохранить слово');
      return null;
    }
  }

  function empty(title, detail, actText, act) {
    const message = node('div', 'voc-empty');
    message.append(node('h3', '', title));
    if (detail) message.append(node('p', 'voc-muted', detail));
    if (act) message.append(button(actText, 'voc-text-button', act));
    list.append(message);
  }

  async function startReview(deckId, focusId) {
    const from = page;
    closeModal(false);
    const current = ++generation;
    try {
      const {openFlashcards} = await import('./flashcards.js?app=35d632136e773e42');
      if (dead || current !== generation) return;
      previousPage = from;
      page = 'review';
      observer?.disconnect();
      root.replaceChildren();
      const reviewHost = node('div', 'voc-review');
      root.append(reviewHost);
      const deck = deckGroups(words()).find(d => d.id === deckId);
      review = openFlashcards(reviewHost, ctx, {words:deck?.words || [], deckId, focusId, onExit:leaveReview, onChange:()=>{}});
    } catch (error) {
      if (!dead && current === generation) {
        page = from;
        build();
        notify('Не удалось открыть карточки');
        console.error('Flashcard view:', error);
      }
    }
  }

  function leaveReview() {
    review?.destroy?.();
    review = null;
    page = previousPage || 'words';
    build();
  }

  function study() {
    const decks = deckGroups(words());
    if (decks.length === 1) { startReview(decks[0].id); return; }
    navigate('decks');
  }

  function navigate(next) {
    closeModal(false);
    page = next;
    if (next === 'words' || next === 'phrases') personalTab = next;
    query = '';
    limit = 45;
    scrollY = 0;
    groupId = null;
    build();
  }

  function back() {
    if (overlay) { closeModal(); return true; }
    if (page === 'review') {
      if (!review?.back?.()) leaveReview();
      return true;
    }
    if (page === 'lexicon' && groupId) {
      groupId = null;
      query = '';
      limit = 45;
      build();
      list.scrollTop = scrollY;
      return true;
    }
    if (page === 'lexicon' || page === 'decks') { navigate(personalTab); return true; }
    return false;
  }

  function exit() { if (!back()) (ctx.back || ctx.home)(); }

  async function fetchReference(index) {
    const revision = generation;
    try {
      const data = await loadSection(index);
      compiled.set(index, data);
      if (dead || revision !== generation) return;
      reference = data;
      refresh();
    } catch {
      if (dead || revision !== generation) return;
      list.replaceChildren();
      empty('Не удалось открыть справочник', 'Проверьте соединение и попробуйте ещё раз.', 'Повторить', () => build());
    }
  }

  function build() {
    ++generation;
    observer?.disconnect();
    root.replaceChildren();
    const header = node('header', 'voc-head');
    const isRef = page === 'lexicon', decks = page === 'decks', config = sections[referenceTab];
    reference = compiled.get(referenceTab) || null;
    const activeGroup = isRef && reference?.groups.find(g => g.id === groupId);
    const backLabel = activeGroup ? ['Все темы', 'Все ситуации', 'Все группы'][referenceTab] :
      isRef || decks ? 'К моим словам' : (ctx.backLabel || 'На полку');
    header.append(button('‹  ' + backLabel, 'voc-back', exit));
    const heading = node('div', 'voc-heading');
    heading.append(node('h1', '', activeGroup?.title || (decks ? 'Колоды' : isRef ? 'Базовый словарь' : 'Словарь')));
    if (!decks && !isRef) heading.append(button('Учить слова', 'voc-strong', study));
    header.append(heading);
    if (!decks) {
      header.append(isRef ? tabs(sections.map(s => s.title), referenceTab, i => {
        referenceTab = i;
        navigate('lexicon');
      }) : tabs(['Слова', 'Словосочетания'], page === 'phrases' ? 1 : 0, i => navigate(i ? 'phrases' : 'words')));
      const field = node('label', 'voc-search');
      field.append(node('span', 'voc-search-icon'));
      search = node('input');
      search.type = 'search';
      search.enterKeyHint = 'search';
      search.placeholder = isRef ? 'Поиск на английском или русском' : page === 'phrases' ? 'Фраза или перевод' : 'Слово или перевод';
      search.setAttribute('aria-label', search.placeholder);
      search.value = query;
      search.addEventListener('input', () => { query = search.value; limit = 45; list.scrollTop = 0; refresh(); });
      search.addEventListener('keydown', e => { if (e.key === 'Enter') search.blur(); });
      field.append(search);
      header.append(field);
    }
    const bar = node('div', 'voc-summary');
    summary = node('div', 'voc-count');
    summary.setAttribute('role', 'status');
    bar.append(summary);
    if (!decks && !isRef) bar.append(button('Базовый словарь ›', 'voc-text-button', () => navigate('lexicon')));
    header.append(bar);
    list = node('div', 'voc-results');
    list.setAttribute('role', 'region');
    list.setAttribute('aria-label', decks ? 'Колоды' : isRef ? config.title : 'Личные записи');
    root.append(header, list);
    footer = null;
    if (!isRef && !decks) {
      footer = node('div', 'voc-footer');
      const phrase = page === 'phrases';
      footer.append(button(phrase ? '＋ Словосочетание' : '＋ Слово', 'voc-text-button', () => editRecord(null, phrase)),
        button('Экспорт TSV', 'voc-text-button', () => exportEntries(phrase ? phrases() : words(), phrase)));
      root.append(footer);
    }
    refresh();
    if (isRef && !reference) fetchReference(referenceTab);
  }

  function showEntries(entries, display) {
    let rendered = 0;
    const append = () => {
      const fragment = document.createDocumentFragment();
      while (rendered < Math.min(limit, entries.length)) fragment.append(display(entries[rendered++]));
      list.append(fragment);
      if (rendered === entries.length) return;
      const next = () => {
        if (dead || !sentinel.isConnected) return;
        observer?.disconnect();
        sentinel.remove();
        limit += 45;
        append();
      };
      const sentinel = button('Показать ещё', 'voc-more', next);
      list.append(sentinel);
      if ('IntersectionObserver' in window) {
        observer = new IntersectionObserver(observations => {
          if (observations.some(item => item.isIntersecting)) next();
        }, {root:list, rootMargin:'100px'});
        observer.observe(sentinel);
      }
    };
    append();
  }

  function refresh() {
    if (dead || page === 'review') return;
    observer?.disconnect();
    list.replaceChildren();
    const needle = key(query);
    const allWords = words();
    if (page === 'decks') {
      const groups = deckGroups(allWords), progress = state.getPref('review.progress', {});
      summary.textContent = groups.length ? 'По 50 слов в порядке добавления.' : '';
      if (!groups.length) { empty('Пока нет карточек', 'Добавьте слова при чтении или из базового словаря.', 'Открыть базовый словарь', () => navigate('lexicon')); return; }
      for (const group of groups) {
        const due = group.words.filter(w => !progress[w.id]?.dueAt || progress[w.id].dueAt <= Date.now()).length;
        const next = due ? null : Math.min(...group.words.map(w => progress[w.id].dueAt));
        const when = due ? 'К повторению сейчас — ' + due : 'Повторение ' + new Date(next).toLocaleDateString('ru', {day:'numeric', month:'long'});
        list.append(groupRow('Колода ' + group.id, '', group.words.length + ' из 50 слов · ' + when, () => startReview(group.id)));
      }
      return;
    }
    if (page === 'lexicon') {
      if (!reference) { summary.textContent = ''; empty('Загружаем справочник…'); return; }
      const config = sections[referenceTab];
      const group = groupId && reference.groups.find(g => g.id === groupId);
      if (!group && !needle) {
        summary.textContent = quantity(reference.entries.length, config.names) + ' · ' + quantity(reference.groups.length, config.groupNames);
        for (const g of reference.groups) list.append(groupRow(g.title, g.entries.length, g.entries.slice(0, 3).map(e => e.term).join(' · '), () => {
          scrollY = list.scrollTop;
          groupId = g.id;
          limit = 45;
          build();
        }));
        return;
      }
      const results = matching(group ? group.entries : reference.entries, needle);
      const saved = new Map(allWords.map(w => [key(w.word), w]));
      summary.textContent = quantity(results.length, config.names);
      showEntries(results, entry => {
        let quick;
        if (referenceTab === 0) {
          quick = button(saved.has(entry.englishKey) ? 'Карточка' : 'В мои слова', 'voc-quick', () => {
            const existing = saved.get(entry.englishKey);
            if (existing) startReview(existing.deckNumber || 1, existing.id);
            else {
              const added = saveReferenceWord(entry);
              if (!added) return;
              saved.set(entry.englishKey, added);
              quick.textContent = 'Карточка';
              quick.setAttribute('aria-label', 'Карточка · ' + entry.term);
            }
          });
          quick.setAttribute('aria-label', quick.textContent + ' · ' + entry.term);
        }
        return row(entry.term, entry.translation, entry.context, '', () => referenceEntry(entry), quick);
      });
      if (!results.length) emptySearch();
      return;
    }
    const phrase = page === 'phrases';
    const records = phrase ? phrases() : allWords;
    footer.lastElementChild.disabled = !records.length;
    const results = matching(records.map(record => ({
      term:phrase ? record.english : record.word, translation:phrase ? record.russian : record.translation, record
    })), needle);
    const size = results.length;
    summary.textContent = phrase ? quantity(size, ['словосочетание','словосочетания','словосочетаний']) :
      quantity(size, ['запись','записи','записей']) + (size ? ' · ' + quantity(deckGroups(allWords).length, ['колода','колоды','колод']) : '');
    showEntries(results, ({term, translation, record}) => row(term, translation, phrase ? '' : record.context,
      [phrase ? '' : 'Колода ' + (record.deckNumber || 1), sourceName(record)].filter(Boolean).join(' · '),
      () => phrase ? editRecord(record, true) : detailWord(record)));
    if (!size) {
      if (needle) emptySearch();
      else empty(phrase ? 'Пока нет словосочетаний' : 'Словарь пока пуст',
        phrase ? 'Выделите фразу в книге и сохраните её перевод.' : 'Коснитесь слова в книге в режиме «В словарь» или добавьте его из базового словаря.');
    }
  }

  function emptySearch() {
    empty('Ничего не найдено', 'Попробуйте другую часть слова или перевода.', 'Сбросить поиск', () => {
      query = search.value = '';
      limit = 45;
      refresh();
      search.focus();
    });
  }

  build();
  if (section === 'study') study();
  return {
    back,
    destroy() {
      dead = true;
      ++generation;
      observer?.disconnect();
      closeModal(false);
      review?.destroy?.();
      root.remove();
    }
  };
}
