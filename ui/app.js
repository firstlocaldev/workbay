'use strict';

// Окно Workbay. Токен приходит в адресе при открытии, сразу убирается из адреса и живёт только в памяти страницы.
// Текст из ответов вставляется только через textContent (имена профилей — чужой ввод).

const params = new URLSearchParams(location.search);
const TOKEN = params.get('t') || '';
history.replaceState(null, '', '/');

const FAST_POLL_MS = 1000;
const SLOW_POLL_MS = 3000;

const $ = (id) => document.getElementById(id);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

let current = null;          // последнее состояние с сервера
let busyRequest = false;     // идёт запрос действия
let dismissedJob = null;     // итог какой задачи уже закрыт
let watchedCreate = null;    // id задачи создания, пока форма скрыта
let driveListLoaded = false; // список дисков получен (иначе профиль создаётся в папке данных, как раньше)
let noUsableDrive = false;   // список получен, но ни на одном диске нет места

async function api(path, body) {
  const options = { headers: { 'X-WORKBAY-Token': TOKEN } };
  if (body !== undefined) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  try {
    const response = await fetch('/api/' + path, options);
    let data = {};
    try { data = await response.json(); } catch { /* пустой ответ */ }
    return { ok: response.ok, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: 'Нет связи с Workbay. Закройте окно и откройте ярлык снова.' } };
  }
}

const errorText = (result) => (result.data && result.data.error) || 'Не получилось выполнить действие.';

// ---------- состояние ----------

async function refresh() {
  const result = await api('state');
  if (result.ok) {
    current = result.data;
    render();
  } else if (result.status === 0 || result.status === 403) {
    showFatal(errorText(result) + (result.status === 403 ? ' Откройте Workbay через ярлык на рабочем столе.' : ''));
  }
  const fast = current && (current.job || (current.lastJob && current.lastJob.id !== dismissedJob));
  setTimeout(refresh, fast ? FAST_POLL_MS : SLOW_POLL_MS);
}

// Заголовок и подсказка экрана сбоя: про VirtualBox — только когда сбой в нём; нет связи с самой программой — про неё.
function setFatalKind(connectionLost) {
  $('fatal-title').textContent = connectionLost ? 'Нет связи с Workbay' : 'Не удаётся подключить VirtualBox';
  $('fatal-hint').hidden = connectionLost;
}

function showFatal(text) {
  setFatalKind(true);
  $('screen-fatal').hidden = false;
  $('fatal-text').textContent = text;
  $('screen-vbox').hidden = true;
  $('screen-template').hidden = true;
  $('screen-main').hidden = true;
}

function render() {
  const state = current;
  if (!langWatched && globalThis.pageI18n) {
    langWatched = true;
    globalThis.pageI18n.onChange(() => { if (current) render(); });
  }
  const warnings = $('warnings');
  warnings.hidden = state.warnings.length === 0;
  warnings.textContent = state.warnings.join(' ');

  // Нет VirtualBox (или он старый) — отдельный экран с кнопкой «Скачать и установить»; остальные сбои — общий экран.
  const needVbox = state.fatalCode === 'no-virtualbox' || state.fatalCode === 'vbox-version';
  $('screen-vbox').hidden = !needVbox;
  $('screen-fatal').hidden = state.fatal === null || needVbox;
  if (state.fatal !== null && !needVbox) { setFatalKind(false); $('fatal-text').textContent = state.fatal; }
  $('screen-template').hidden = state.fatal !== null || state.template;
  if (!$('screen-template').hidden) { fillNearbyImage(); renderApps(state); renderLanguages(state); fillDownloadedIso(state); }
  $('screen-main').hidden = state.fatal !== null || !state.template;

  renderHyperV(state);
  const memoryWarning = $('memory-warning');
  memoryWarning.hidden = !(state.resources && state.resources.warning);
  memoryWarning.textContent = state.resources && state.resources.warning ? state.resources.warning : '';
  renderJob(state);
  renderImages(state);
  renderLayouts(state);
  renderProfiles(state);
  if (globalThis.workbaySummary) globalThis.workbaySummary.render(state);
  $('about-version').textContent = state.version || '';
  updateButtons();
}

// Hyper-V: «on» — предупреждение с кнопкой, «restart» — уже выключен, осталось перезагрузить компьютер.
function renderHyperV(state) {
  const mode = state.hyperV || 'none';
  $('hyperv-notice').hidden = mode === 'none';
  $('hyperv-on').hidden = mode !== 'on';
  $('hyperv-off').hidden = mode !== 'on';
  $('hyperv-restart').hidden = mode !== 'restart';
}

$('hyperv-off').addEventListener('click', () => confirmAction('Выключить Hyper-V?',
  'Workbay выключит Hyper-V и основанную на нём защиту Windows. Windows один раз спросит разрешение администратора. Защита компьютера станет слабее, и потом нужно перезагрузить компьютер.',
  'Выключить', () => act('hyperv/disable', { confirm: true })));

for (const button of document.querySelectorAll('button[data-link]')) {
  // Окно присылает только имя ссылки; адрес и открытие в браузере — на стороне программы (белый список).
  button.addEventListener('click', () => { void api('open-link', { id: button.dataset.link }); });
}

const isBusy = () => busyRequest || (current !== null && current.job !== null);

function updateButtons() {
  const busy = isBusy();
  for (const id of ['new-open', 'probe-btn', 'create-btn', 'build-start', 'iso-fetch', 'win-language', 'iso-pick', 'image-open', 'image-open-first', 'image-pick', 'image-add', 'vbox-install', 'ready-pick', 'ready-use', 'import-start', 'hyperv-off']) $(id).disabled = busy;
  if (noUsableDrive) $('create-btn').disabled = true;
  for (const button of document.querySelectorAll('#profiles button')) button.disabled = busy || button.dataset.locked === '1';
}

// ---------- ход операции ----------

function renderJob(state) {
  const job = state.job || (state.lastJob && state.lastJob.id !== dismissedJob ? state.lastJob : null);
  $('job').hidden = job === null;
  if (job === null) return;
  $('job-title').textContent = job.title;
  const progress = job.progress || null;
  if (shownJobId !== job.id) {
    shownJobId = job.id;
    // У задач без шагов (запуск, шаблон…) технические строки — единственный ход работы, их показываем сразу.
    $('job-details').open = progress === null;
  }
  renderProgress(job, progress);
  const spinner = $('job-spinner');
  spinner.className = 'spinner' + (job.status === 'done' ? ' done' : job.status === 'error' ? ' error' : '');
  const message = $('job-message');
  message.hidden = job.message === null;
  const failed = progress ? progress.steps.find((step) => step.state === 'failed') : null;
  if (failed && job.message) {
    const stepTitle = failed.title;
    const reason = job.message;
    message.textContent = `Не получилось на шаге «${stepTitle}». ${reason}`;
  } else {
    message.textContent = job.message || '';
  }
  message.className = job.status === 'error' ? 'error' : '';
  const todo = $('job-todo');
  todo.hidden = !failed;
  if (failed) {
    const advice = failed.hint;
    todo.textContent = `Что делать: ${advice}`;
  }
  $('job-start').hidden = !(job.kind === 'create' && job.status === 'done' && job.profileId);
  const list = $('job-lines');
  list.replaceChildren(...job.lines.slice(-12).map((line) => el('li', '', line)));
  list.scrollTop = list.scrollHeight;
  $('job-close').hidden = job.status === 'running';

  if (watchedCreate === job.id && job.status !== 'running') finishCreate(job);
}

const STEP_MARK = { done: '✓', pending: '○', failed: '✕' };
let shownJobId = null;       // задача, чей блок уже показан (чтобы не сбрасывать «Подробнее» при каждом опросе)
let timerStart = null;       // когда началась идущая задача с шагами (мс, время приходит с сервера)
let timerTypical = null;

// Шаги с отметками, полоска и строка «Осталось ~5 мин» (считает job-eta.js, обновляется здесь раз в секунду).
function renderProgress(job, progress) {
  $('job-progress').hidden = progress === null;
  if (progress === null) {
    timerStart = null;
    return;
  }
  const running = job.status === 'running';
  timerStart = running ? progress.startedAt : null;
  timerTypical = progress.typicalMinutes;
  tickTimer();
  $('job-timer').hidden = !running;
  $('job-hint').hidden = !running;
  const done = progress.steps.filter((step) => step.state === 'done').length;
  const bar = $('job-bar');
  bar.max = progress.steps.length;
  bar.value = done + (running ? 0.5 : 0);
  $('job-steps').replaceChildren(...progress.steps.map((step) => {
    const item = el('li', 'step ' + step.state);
    item.append(step.state === 'current' ? el('span', 'spinner') : el('span', 'mark', STEP_MARK[step.state]), el('span', '', step.title));
    return item;
  }));
}

function tickTimer() {
  if (timerStart === null || timerTypical === null) return;
  const left = globalThis.workbayEta.remainingMinutes(Date.now() - timerStart, timerTypical);
  $('job-timer').textContent = left === null ? 'Идёт дольше обычного — подождите ещё.' : `Осталось ~${left} мин`;
}
setInterval(tickTimer, 1000);

$('job-start').addEventListener('click', () => {
  const job = current && current.lastJob;
  if (!job || !job.profileId) return;
  dismissedJob = job.id;
  $('job').hidden = true;
  act('profiles/start', { id: job.profileId });
});

function finishCreate(job) {
  watchedCreate = null;
  if (job.status === 'done') {
    resetForm();
    return;
  }
  openForm();
  showNewError(job.message || 'Профиль не создан.');
  if (job.errorCode === 'proxy-unreachable') $('unreachable-row').hidden = false;
}

$('job-close').addEventListener('click', () => {
  if (current && current.lastJob) dismissedJob = current.lastJob.id;
  $('job').hidden = true;
});

// ---------- список профилей ----------

const STATE_DOT = { running: 'ok pulse', stopped: 'off', preparing: 'wa pulse' };
const STATE_LABEL = { running: 'Работает', stopped: 'Выключен', preparing: 'Готовится' };

// Язык окна (переключатель page-i18n появляется чуть позже скрипта; до этого — русский).
const currentLang = () => (globalThis.pageI18n ? globalThis.pageI18n.lang : 'ru');
// Название образа хранится на двух языках: английское показываем в английском окне, если оно есть.
const localTitle = (title, titleEn) => (currentLang() === 'en' && titleEn ? titleEn : title);
let langWatched = false;

// Названия стран сервер присылает по-русски; на английском берём из словаря браузера по коду страны.
function regionName(code, fallback) {
  if (!code || currentLang() !== 'en') return fallback;
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) || fallback; } catch { return fallback; }
}

function formatTime(iso) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(currentLang() === 'en' ? 'en-GB' : 'ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function proxyLine(profile) {
  const scheme = profile.proxy.scheme === 'socks5' ? 'SOCKS5' : 'HTTP';
  const countryName = regionName(profile.country, profile.countryName);
  const place = countryName ? countryName + ' · ' : '';
  return place + scheme + ' ' + profile.proxy.host + ':' + profile.proxy.port;
}

function checkLine(profile) {
  const check = profile.lastCheck;
  if (!check) return 'Прокси ещё не проверялся';
  if (!check.ok) return 'Проверка ' + formatTime(check.at) + ': ' + (check.reason || 'прокси не отвечает');
  const countryName = regionName(check.country, check.countryName);
  const country = countryName ? countryName + ', ' : '';
  return 'Проверка ' + formatTime(check.at) + ': ' + country + 'IP ' + check.ip;
}

function renderProfiles(state) {
  const box = $('profiles');
  $('empty').hidden = state.profiles.length > 0;
  box.replaceChildren(...state.profiles.map((profile) => {
    const card = el('div', 'card glass profile ' + profile.state);

    const info = el('div');
    const title = el('div', 'name');
    // Имя профиля вводит человек — не переводится.
    const nameNode = el('span', '', profile.name);
    nameNode.setAttribute('data-no-i18n', '');
    title.append(el('i', 'd ' + (STATE_DOT[profile.state] || 'off')), nameNode, el('span', 'badge ' + profile.state, STATE_LABEL[profile.state] || ''));
    info.append(title, el('div', 'meta', proxyLine(profile)));
    // Название образа вводит человек — не переводится.
    const imageLine = el('div', 'meta');
    const imageName = el('span', '', localTitle(profile.imageTitle, profile.imageTitleEn));
    imageName.setAttribute('data-no-i18n', '');
    imageLine.append(el('span', '', 'Образ:'), document.createTextNode(' '), imageName);
    info.append(imageLine);

    const check = el('div', 'meta', checkLine(profile));

    const buttons = el('div', 'buttons');
    if (profile.state === 'running') buttons.append(button('Остановить', 'secondary', () => act('profiles/stop', { id: profile.id })), button('Вставить текст из буфера', 'secondary', () => act('profiles/paste', { id: profile.id })));
    else buttons.append(button('Запустить', '', () => act('profiles/start', { id: profile.id })));
    buttons.append(
      button('Проверить прокси', 'secondary', () => checkProxy(profile)),
      button('Сбросить', 'secondary', () => confirmAction('Сбросить профиль «' + profile.name + '»?',
        'Профиль вернётся в чистое состояние. Всё, что внутри Windows этого профиля (файлы, входы, настройки), пропадёт.',
        'Сбросить', () => act('profiles/reset', { id: profile.id, confirm: true }))),
      button('Удалить', 'danger', () => confirmAction('Удалить профиль «' + profile.name + '»?',
        'Виртуальные машины, диски и ярлык профиля будут удалены. Это нельзя отменить.',
        'Удалить', () => act('profiles/delete', { id: profile.id, confirm: true }))),
    );
    card.append(info, check, buttons);
    const resources = resourcesBlock(profile);
    resources.classList.add('wide');
    card.append(resources, filesBlock(profile));
    return card;
  }));
}

function button(text, kind, onClick) {
  const node = el('button', 'small ' + kind, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

async function act(path, body) {
  busyRequest = true;
  updateButtons();
  const result = await api(path, body);
  busyRequest = false;
  if (!result.ok) alertError(errorText(result));
  await refreshNow();
}

async function refreshNow() {
  const result = await api('state');
  if (result.ok) { current = result.data; render(); }
}

function alertError(text) {
  confirmAction('Не получилось', text, null, null);
}

async function checkProxy(profile) {
  busyRequest = true;
  updateButtons();
  const result = await api('profiles/check', { id: profile.id });
  busyRequest = false;
  if (!result.ok) alertError(errorText(result));
  await refreshNow();
}

// ---------- подтверждение ----------

let modalAction = null;

function confirmAction(title, text, okLabel, action) {
  $('modal-title').textContent = title;
  $('modal-text').textContent = text;
  modalAction = action;
  $('modal-ok').textContent = okLabel || 'Понятно';
  $('modal-ok').className = action ? 'danger' : '';
  $('modal-cancel').hidden = !action;
  $('modal').hidden = false;
}

$('modal-ok').addEventListener('click', () => {
  const action = modalAction;
  modalAction = null;
  $('modal').hidden = true;
  if (action) action();
});
$('modal-cancel').addEventListener('click', () => {
  modalAction = null;
  $('modal').hidden = true;
});

// ---------- новый профиль ----------

function formBody() {
  const scheme = $('f-scheme').value;
  return {
    scheme,
    host: $('f-host').value.trim(),
    port: $('f-port').value.trim(),
    username: $('f-user').value.trim(),
    password: $('f-pass').value,
    udp: scheme === 'socks5' && $('f-udp').checked,
  };
}

// Список дисков приходит с сервера (только буквы и числа); клиент потом присылает одну букву.
async function loadDrives() {
  const select = $('f-drive');
  select.replaceChildren();
  driveListLoaded = false;
  noUsableDrive = false;
  const result = await api('drives');
  if (!result.ok) {
    $('drive-hint').textContent = 'Не удалось получить список дисков: профиль будет создан в папке данных Workbay.';
    updateButtons();
    return;
  }
  driveListLoaded = true;
  for (const drive of result.data.drives) {
    const option = document.createElement('option');
    option.value = drive.letter;
    option.disabled = !drive.usable;
    option.textContent = drive.letter + ': \u2014 ' + drive.freeGb + ' ГБ свободно' + (drive.usable ? '' : ' (' + drive.reason + ')');
    select.append(option);
  }
  if (result.data.defaultLetter) select.value = result.data.defaultLetter;
  noUsableDrive = !result.data.defaultLetter;
  $('drive-hint').textContent = noUsableDrive
    ? 'Ни на одном диске нет достаточно места: освободите не меньше 60 ГБ.'
    : 'Профилю нужно не меньше 60 ГБ свободного места.';
  updateButtons();
}

// Свободное место на диске профилей — в шапку (список дисков с сервера; ошибка — пилюля скрыта).
const DISK_REFRESH_MS = 60_000;
async function refreshDisk() {
  const result = await api('drives');
  let drive = null;
  if (result.ok && Array.isArray(result.data.drives)) {
    const letter = result.data.defaultLetter;
    const usable = result.data.drives.filter((item) => item.usable);
    drive = usable.find((item) => item.letter === letter) || usable.sort((x, y) => y.freeGb - x.freeGb)[0] || null;
  }
  if (globalThis.workbaySummary) globalThis.workbaySummary.setDisk(drive);
  setTimeout(refreshDisk, DISK_REFRESH_MS);
}

// ---------- образы ----------

let imagesShown = '';   // из чего собран список образов в форме (чтобы не сбрасывать выбор при каждом опросе)

// Список образов приходит с сервера; клиент потом присылает только id из этого списка. Названия вставляются через textContent.
function renderImages(state) {
  const select = $('f-image');
  const signature = currentLang() + JSON.stringify(state.images.map((image) => [image.id, image.title, image.titleEn, image.os]));
  if (signature === imagesShown) return;
  imagesShown = signature;
  const wanted = select.value || state.defaultImage;
  select.replaceChildren(...state.images.map((image) => {
    const option = document.createElement('option');
    option.value = image.id;
    option.textContent = localTitle(image.title, image.titleEn);
    option.setAttribute('data-no-i18n', '');
    return option;
  }));
  select.value = state.images.some((image) => image.id === wanted) ? wanted : (state.defaultImage || '');
}

// Раскладки приходят с сервера (единая таблица); клиент присылает только отмеченные id.
let layoutsShown = '';

function renderLayouts(state) {
  const signature = JSON.stringify(state.keyboardLayouts || []);
  if (signature === layoutsShown) return;
  layoutsShown = signature;
  const box = $('f-layouts');
  const defaults = new Set(state.defaultKeyboardLayouts || []);
  box.replaceChildren(...(state.keyboardLayouts || []).map((layout) => {
    const label = el('label', 'check');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = layout.id;
    input.checked = defaults.has(layout.id);
    input.defaultChecked = input.checked;
    label.append(input, document.createTextNode(' '), el('span', '', layout.label));
    return label;
  }));
}

// Выбор программ шаблона: каталог приходит с сервера (подписи ru/en), клиент присылает только отмеченные id; незнакомые сервер отклонит.
let pickedApps = null;
let appsShown = '';

function syncApps() {
  const groups = $('app-groups');
  for (const input of groups.querySelectorAll('input[data-app]')) input.checked = pickedApps.has(input.dataset.app);
  for (const input of groups.querySelectorAll('input[data-group]')) {
    const items = [...groups.querySelectorAll('input[data-app][data-in="' + input.dataset.group + '"]')];
    const count = items.filter((item) => item.checked).length;
    input.checked = items.length > 0 && count === items.length;
    input.indeterminate = count > 0 && count < items.length;
  }
}

function renderApps(state) {
  const catalog = state.appCatalog;
  if (!catalog) return;
  const lang = currentLang() === 'en' ? 'en' : 'ru';
  const signature = lang + JSON.stringify(catalog);
  if (signature === appsShown) return;
  appsShown = signature;
  if (!pickedApps) pickedApps = new Set(catalog.presets.find((preset) => preset.id === catalog.defaultPreset).appIds);
  const text = (value, tag) => { const node = el(tag, '', value[lang]); node.setAttribute('data-no-i18n', ''); return node; };
  $('app-presets').replaceChildren(...catalog.presets.map((preset) => {
    const button = el('button', 'secondary');
    button.type = 'button';
    button.textContent = preset.label[lang];
    button.setAttribute('data-no-i18n', '');
    button.addEventListener('click', () => { pickedApps = new Set(preset.appIds); syncApps(); });
    return button;
  }));
  $('app-groups').replaceChildren(...catalog.groups.flatMap((group) => {
    const apps = catalog.apps.filter((app) => app.group === group.id);
    if (apps.length === 0) return [];
    const head = el('label', 'check group');
    const all = document.createElement('input');
    all.type = 'checkbox';
    all.dataset.group = group.id;
    all.addEventListener('change', () => { for (const app of apps) { if (all.checked) pickedApps.add(app.id); else pickedApps.delete(app.id); } syncApps(); });
    head.append(all, document.createTextNode(' '), text(group.label, 'span'));
    const items = el('div', 'app-items');
    for (const app of apps) {
      const row = el('label', 'check');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.app = app.id;
      input.dataset.in = group.id;
      input.addEventListener('change', () => { if (input.checked) pickedApps.add(app.id); else pickedApps.delete(app.id); syncApps(); });
      row.append(input, document.createTextNode(' '), text(app.label, 'span'));
      items.append(row);
    }
    const box = el('div', 'app-group');
    box.append(head, items);
    return [box];
  }));
  syncApps();
}

function showImageForm(visible) {
  $('image-form').hidden = !visible;
  $('image-error').hidden = true;
  if (visible) $('image-path').focus();
}

for (const id of ['image-open', 'image-open-first']) $(id).addEventListener('click', () => showImageForm(true));
$('image-cancel').addEventListener('click', () => showImageForm(false));

$('image-pick').addEventListener('click', async () => {
  busyRequest = true;
  updateButtons();
  const result = await api('pick-image', { lang: currentLang() });
  busyRequest = false;
  updateButtons();
  if (result.ok && result.data.path) $('image-path').value = result.data.path;
  else if (!result.ok) showImageError(errorText(result));
});

function showImageError(text) {
  $('image-error').hidden = false;
  $('image-error').textContent = text;
}

$('image-add').addEventListener('click', async () => {
  $('image-error').hidden = true;
  busyRequest = true;
  updateButtons();
  const result = await api('images', { path: $('image-path').value.trim(), title: $('image-title').value.trim() });
  busyRequest = false;
  if (!result.ok) {
    showImageError(errorText(result));
    updateButtons();
    return;
  }
  $('image-path').value = '';
  $('image-title').value = '';
  showImageForm(false);
  await refreshNow();
});

// ---------- память и ядра ----------

const GB_MB = 1024;
let resourcesTouched = false;   // человек двигал ползунки в форме (иначе размер считает сервер)
const drafts = new Map();       // профиль -> значения ползунков в карточке, пока человек их не применил
const openCards = new Set();    // профили, у которых раскрыт блок «Память и ядра»

const gbText = (mb) => String(mb / GB_MB);

function setupSlider(input, min, max, step, value) {
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(Math.min(max, Math.max(min, value)));
  input.disabled = min === max;
}

function syncFormSliders() {
  $('f-mem-val').textContent = `${gbText(Number($('f-mem').value))} ГБ`;
  $('f-cpu-val').textContent = String($('f-cpu').value);
}

function loadFormSliders() {
  const resources = current && current.resources;
  if (!resources) return;
  const { limits, defaults } = resources;
  resourcesTouched = false;
  setupSlider($('f-mem'), limits.memory.minMb, limits.memory.maxMb, limits.memory.stepMb, defaults.memoryMb);
  setupSlider($('f-cpu'), limits.cpus.min, limits.cpus.max, 1, defaults.cpus);
  syncFormSliders();
}

for (const id of ['f-mem', 'f-cpu']) {
  $(id).addEventListener('input', () => { resourcesTouched = true; syncFormSliders(); });
}

// Блок «Память и ядра» в карточке: у профиля, который не выключен, серый с подсказкой.
function resourcesBlock(profile) {
  const resources = current && current.resources;
  const box = el('details', 'resources');
  if (!resources) return box;
  const { limits } = resources;
  const stopped = profile.state === 'stopped';
  const draft = drafts.get(profile.id) || { memoryMb: profile.memoryMb, cpus: profile.cpus };
  box.open = openCards.has(profile.id);
  box.addEventListener('toggle', () => { if (box.open) openCards.add(profile.id); else openCards.delete(profile.id); });
  const gb = Math.round(profile.memoryMb / GB_MB);
  const summaryText = `Память и ядра: ${gb} ГБ, ${profile.cpus}`;
  box.append(el('summary', '', summaryText));

  const mem = document.createElement('input');
  mem.type = 'range';
  const cpu = document.createElement('input');
  cpu.type = 'range';
  const memValue = el('span');
  const cpuValue = el('span');
  setupSlider(mem, limits.memory.minMb, limits.memory.maxMb, limits.memory.stepMb, Math.round(draft.memoryMb / GB_MB) * GB_MB);
  setupSlider(cpu, limits.cpus.min, limits.cpus.max, 1, draft.cpus);
  const showValues = () => {
    memValue.textContent = `${gbText(Number(mem.value))} ГБ`;
    cpuValue.textContent = String(cpu.value);
  };
  showValues();
  const apply = button('Применить', 'small', () => {
    drafts.delete(profile.id);
    act('profiles/resources', { id: profile.id, memoryMb: Number(mem.value), cpus: Number(cpu.value) });
  });
  const onInput = () => {
    drafts.set(profile.id, { memoryMb: Number(mem.value), cpus: Number(cpu.value) });
    showValues();
  };
  mem.addEventListener('input', onInput);
  cpu.addEventListener('input', onInput);
  if (!stopped) {
    mem.disabled = true;
    cpu.disabled = true;
    apply.disabled = true;
    apply.dataset.locked = '1';
  }
  const row = (label, input, value) => {
    const line = el('label', 'slider');
    line.append(el('span', '', label), input, value);
    return line;
  };
  box.append(row('Память', mem, memValue), row('Ядра', cpu, cpuValue));
  box.append(stopped ? apply : el('p', 'hint', 'Выключите профиль, чтобы изменить.'));
  if (stopped) box.append(el('p', 'hint', 'Изменения вступят в силу при следующем запуске профиля.'));
  return box;
}

// Блок «Передать файлы»: папка ПК становится диском в выключенном профиле.
function filesBlock(profile) {
  const stopped = profile.state === 'stopped';
  const send = button('Передать файлы…', 'secondary', () => pickAndSendFiles(profile));
  const remove = button('Убрать диск', 'secondary', () => act('profiles/files-remove', { id: profile.id }));
  if (!stopped) {
    for (const node of [send, remove]) { node.disabled = true; node.dataset.locked = '1'; }
  }
  const buttons = el('div', 'buttons');
  buttons.append(send, remove);
  const box = el('div', 'files wide');
  box.append(buttons, el('p', 'hint', stopped
    ? 'Папка с этого ПК появится в Windows профиля как диск WORKBAY_FILES (только чтение).'
    : 'Выключите профиль, чтобы передать файлы.'));
  return box;
}

async function pickAndSendFiles(profile) {
  busyRequest = true;
  updateButtons();
  const result = await api('pick-folder', { lang: currentLang() });
  busyRequest = false;
  updateButtons();
  if (!result.ok) { alertError(errorText(result)); return; }
  if (result.data.path) act('profiles/files', { id: profile.id, folder: result.data.path });
}

function openForm() {
  loadFormSliders();
  $('new-form').hidden = false;
  $('new-open').hidden = true;
  loadDrives();
}

function resetForm() {
  $('new-form').reset();
  lastSplitLine = '';
  $('new-form').hidden = true;
  $('new-open').hidden = false;
  $('probe-result').hidden = true;
  $('unreachable-row').hidden = true;
  $('new-error').hidden = true;
  syncScheme();
}

function showNewError(text) {
  $('new-error').hidden = !text;
  $('new-error').textContent = text || '';
}

function syncScheme() {
  const socks = $('f-scheme').value === 'socks5';
  $('udp-row').hidden = !socks;
  if (!socks) $('f-udp').checked = false;
}

// После любого изменения данных прокси прежняя проверка уже не про них.
function forgetProbe() {
  $('probe-result').hidden = true;
  $('unreachable-row').hidden = true;
}

$('f-scheme').addEventListener('change', () => { syncScheme(); forgetProbe(); });

// Целая строка прокси в поле «Адрес» (вставка или выход из поля) раскладывается по полям сервером: разбор один, в src/proxy-line.ts.
let lastSplitLine = '';
async function splitHostLine() {
  const line = $('f-host').value.trim();
  if (!/[:@]/.test(line) || /^\[[0-9a-f:.]+\]$/i.test(line) || line === lastSplitLine) return;
  lastSplitLine = line;
  const result = await api('proxy/split', { line });
  if ($('f-host').value.trim() !== line) return; // пока ждали, человек уже правит поле
  if (!result.ok) {
    showNewError(errorText(result));
    return;
  }
  showNewError('');
  const parts = result.data;
  if (parts.scheme) { $('f-scheme').value = parts.scheme; syncScheme(); }
  $('f-host').value = parts.host;
  $('f-port').value = parts.port;
  if (parts.username) { $('f-user').value = parts.username; $('f-pass').value = parts.password; }
  forgetProbe();
}
$('f-host').addEventListener('paste', () => setTimeout(() => { lastSplitLine = ''; splitHostLine(); }, 0));
$('f-host').addEventListener('change', splitHostLine);
for (const id of ['f-host', 'f-port', 'f-user', 'f-pass', 'f-udp']) $(id).addEventListener('input', forgetProbe);
$('new-open').addEventListener('click', openForm);
$('new-cancel').addEventListener('click', resetForm);

$('probe-btn').addEventListener('click', async () => {
  showNewError('');
  busyRequest = true;
  updateButtons();
  $('probe-result').hidden = true;
  const result = await api('probe', formBody());
  busyRequest = false;
  updateButtons();
  const box = $('probe-result');
  box.hidden = false;
  if (!result.ok) {
    box.className = 'notice bad';
    box.textContent = errorText(result);
    return;
  }
  if (result.data.ok) {
    box.className = 'notice ok';
    box.textContent = 'Прокси работает: ' + regionName(result.data.country, result.data.countryName || result.data.country) + ', IP ' + result.data.ip + ', пояс ' + result.data.timezone + '.';
    $('unreachable-row').hidden = true;
  } else {
    box.className = 'notice bad';
    box.textContent = 'Прокси не отвечает: ' + result.data.reason + '.';
    $('unreachable-row').hidden = false;
  }
});

$('new-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  showNewError('');
  const body = { ...formBody(), name: $('f-name').value.trim(), allowUnreachable: $('f-unreachable').checked };
  if (driveListLoaded) body.drive = $('f-drive').value;
  if ($('f-image').value) body.image = $('f-image').value;
  const layouts = [...$('f-layouts').querySelectorAll('input:checked')].map((input) => input.value);
  if (layouts.length === 0) {
    showNewError('Отметьте хотя бы одну раскладку клавиатуры.');
    return;
  }
  body.keyboardLayouts = layouts;
  if (resourcesTouched) {
    body.memoryMb = Number($('f-mem').value);
    body.cpus = Number($('f-cpu').value);
  }
  busyRequest = true;
  updateButtons();
  const result = await api('profiles', body);
  busyRequest = false;
  if (!result.ok) {
    showNewError(errorText(result));
    updateButtons();
    return;
  }
  // Форма прячется, но значения остаются: если создание не получится, всё будет на месте.
  watchedCreate = result.data.id;
  $('new-form').hidden = true;
  await refreshNow();
});

// ---------- шаблон Windows ----------

$('iso-pick').addEventListener('click', async () => {
  busyRequest = true;
  updateButtons();
  const result = await api('pick-iso', { lang: currentLang() });
  busyRequest = false;
  updateButtons();
  if (result.ok && result.data.path) $('iso-path').value = result.data.path;
  else if (!result.ok) {
    $('template-error').hidden = false;
    $('template-error').textContent = errorText(result);
  }
});

// «Начать»: образ (свой, готовый скачанный или с сайта Microsoft) и подготовка шаблона одной задачей на сервере.
$('build-start').addEventListener('click', async () => {
  $('template-error').hidden = true;
  busyRequest = true;
  updateButtons();
  const body = { language: $('win-language').value, apps: pickedApps ? [...pickedApps] : undefined, variant: selectedVariant() };
  const iso = $('iso-path').value.trim();
  if (iso) body.iso = iso;
  const result = await api('template/auto', body);
  busyRequest = false;
  showError('template-error', result);
  await refreshNow();
});

// Вариант Windows и язык образа; язык по умолчанию — язык окна (русский → Русский, иначе English (United States)).
const selectedVariant = () => document.querySelector('input[name="win-variant"]:checked').value;

for (const radio of document.querySelectorAll('input[name="win-variant"]')) {
  radio.addEventListener('change', () => {
    const original = selectedVariant() === 'original';
    $('apps-hint-lite').hidden = original;
    $('apps-hint-original').hidden = !original;
  });
}

let languagesShown = '';
let languageTouched = false;
function renderLanguages(state) {
  const languages = state.windowsLanguages || [];
  const signature = JSON.stringify(languages);
  const select = $('win-language');
  if (signature === languagesShown) {
    if (!languageTouched) select.value = defaultLanguage();
    return;
  }
  languagesShown = signature;
  select.replaceChildren(...languages.map((language) => {
    const option = document.createElement('option');
    option.value = language.id;
    option.textContent = language.label;
    option.setAttribute('data-no-i18n', '');
    return option;
  }));
  if (!languageTouched) select.value = defaultLanguage();
}
const defaultLanguage = () => (currentLang() === 'ru' ? 'ru-RU' : 'en-US');
$('win-language').addEventListener('change', () => { languageTouched = true; checkDownloadedIso(); });

// Образ выбранного языка уже скачан целиком — подсказка в «Настройках»; «Начать» возьмёт его сам, второй раз не качает.
let isoFilledJob = null;
let downloadedFor = '';
async function checkDownloadedIso() {
  const language = $('win-language').value;
  if (!language) return;
  const result = await api('iso/ready', { language });
  $('iso-ready').hidden = !(result.ok && result.data.path);
}
function fillDownloadedIso(state) {
  const language = $('win-language').value;
  if (language && downloadedFor !== language) { downloadedFor = language; checkDownloadedIso(); }
  const job = state.lastJob;
  if (job && job.kind === 'iso' && job.status === 'done' && job.id !== isoFilledJob) {
    isoFilledJob = job.id;
    checkDownloadedIso();
  }
}

$('iso-fetch').addEventListener('click', async () => {
  $('template-error').hidden = true;
  busyRequest = true;
  updateButtons();
  const result = await api('iso/download', { language: $('win-language').value });
  busyRequest = false;
  if (!result.ok) {
    $('template-error').hidden = false;
    $('template-error').textContent = errorText(result);
  }
  await refreshNow();
});

// ---------- готовый Windows и установка VirtualBox ----------

function showError(id, result) {
  $(id).hidden = result.ok;
  $(id).textContent = result.ok ? '' : errorText(result);
}

$('ready-pick').addEventListener('click', async () => {
  busyRequest = true;
  updateButtons();
  const result = await api('pick-image', { lang: currentLang() });
  busyRequest = false;
  updateButtons();
  if (result.ok && result.data.path) {
    $('ready-path').value = result.data.path;
    $('ready-found').hidden = true;
  } else if (!result.ok) showError('template-error', result);
});

// Импорт готового Windows: из «Настроек» или кнопкой «Использовать его», когда файл найден рядом с программой.
async function importReady() {
  $('template-error').hidden = true;
  busyRequest = true;
  updateButtons();
  const result = await api('template/import', { path: $('ready-path').value.trim() });
  busyRequest = false;
  showError('template-error', result);
  await refreshNow();
}
$('import-start').addEventListener('click', importReady);
$('ready-use').addEventListener('click', importReady);

// Файл готового Windows лежит рядом с программой — подставляем его сами (один раз, пока окно открыто); «Выбрать файл…» остаётся запасным.
let nearbyChecked = false;
async function fillNearbyImage() {
  if (nearbyChecked) return;
  nearbyChecked = true;
  const result = await api('images/nearby', {});
  if (!result.ok || result.data.files.length === 0 || $('ready-path').value !== '') return;
  const file = result.data.files[0];
  $('ready-path').value = file;
  $('ready-found-name').textContent = file.slice(file.lastIndexOf('\\') + 1);
  $('ready-found').hidden = false;
}

$('vbox-install').addEventListener('click', async () => {
  busyRequest = true;
  updateButtons();
  const result = await api('virtualbox/install', {});
  busyRequest = false;
  if (!result.ok) alertError(errorText(result));
  await refreshNow();
});

syncScheme();
refresh();
refreshDisk();
