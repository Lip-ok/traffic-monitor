import { BUCKET_MS, BUCKETS } from './metrics.js';
import { STATE_KEY } from './storage.js';

const $ = id => document.getElementById(id);
const labels = {
  document: 'Документы', image: 'Изображения', media: 'Аудио и видео', script: 'JavaScript',
  style: 'CSS', font: 'Шрифты', fetch: 'Fetch / XHR', other: 'Прочее'
};
const number = new Intl.NumberFormat('ru', { maximumFractionDigits: 2 });
const date = new Intl.DateTimeFormat('ru', { dateStyle: 'short', timeStyle: 'short' });
let model;
let tabId;
let revision = 0;
let busy = false;
let refreshTimer;

function bytes(value) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${number.format(value)} ${units[unit]}`;
}

function annotated(value, estimated, unknown) {
  if (!value && unknown) return '—';
  return `${estimated || unknown ? '≈ ' : ''}${bytes(value)}`;
}

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function row(title, detail, value) {
  const node = element('li', undefined, 'resource-row');
  const text = element('div');
  const name = element('span', title, 'resource-name');
  name.title = title;
  text.append(name, element('small', detail));
  node.append(text, element('strong', value));
  return node;
}

function svg(tag, attrs, value) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, attr] of Object.entries(attrs)) node.setAttribute(key, attr);
  if (value !== undefined) node.textContent = value;
  return node;
}

function renderChart(visit) {
  const chart = $('chart');
  const end = Math.floor((visit?.endedAt ?? Date.now()) / BUCKET_MS);
  const points = Array.from({ length: BUCKETS }, (_, index) =>
    visit?.stats.buckets[end - BUCKETS + 1 + index] ?? { down: 0, up: 0 });
  const peak = Math.max(0, ...points.flatMap(p => [p.down, p.up]));
  chart.setAttribute('aria-label', peak
    ? `Объём по интервалам за последние 20 минут. Максимум за интервал: ${bytes(peak)}.`
    : 'В последние 20 минут нет учтённых байтов.');
  const x = index => 54 + index * 294 / (BUCKETS - 1);
  const y = value => 91 - (peak ? value / peak : 0) * 78;
  const line = key => points.map((point, index) => `${index ? 'L' : 'M'}${x(index)},${y(point[key])}`).join(' ');
  const grid = svg('path', { class: 'chart-grid', d: 'M53 13H349 M53 52H349 M53 91H349' });
  chart.replaceChildren(grid, svg('text', { x: 0, y: 16, class: 'chart-label' }, bytes(peak)),
    svg('text', { x: 0, y: 94, class: 'chart-label' }, '0 B'));
  if (!peak) {
    chart.append(svg('text', { x: 200, y: 48, 'text-anchor': 'middle', class: 'chart-label' }, 'Нет учтённых байтов'));
    return;
  }
  const down = line('down');
  chart.append(svg('path', { d: `${down} L348,91 L54,91 Z`, class: 'chart-area' }),
    svg('path', { d: down, class: 'chart-series chart-down' }),
    svg('path', { d: line('up'), class: 'chart-series chart-up' }));
}

function renderVisit(visit, settings, paused) {
  const stats = visit?.stats;
  const active = Boolean(visit && settings.enabled && !paused);
  $('site').textContent = visit?.host ?? 'Нет HTTP/HTTPS-сайта';
  $('site').title = visit?.host ?? '';
  $('status').dataset.active = active;
  $('status-text').textContent = !visit ? 'Недоступно' : !settings.enabled ? 'Остановлено' : paused ? 'Пауза' : 'Активно';
  $('monitor-toggle').textContent = settings.enabled ? 'Остановить' : 'Запустить';
  $('monitor-toggle').disabled = busy;
  $('site-toggle').textContent = paused ? 'Включить сайт' : 'Пауза для сайта';
  $('site-toggle').disabled = busy || !visit;
  $('reset').disabled = busy || !visit;
  $('total').textContent = stats ? annotated(stats.down + stats.up, stats.approxDown, stats.unknownDown + stats.unknownUp) : '—';
  $('download').textContent = stats ? annotated(stats.down, stats.approxDown, stats.unknownDown) : '—';
  $('upload').textContent = stats ? annotated(stats.up, false, stats.unknownUp) : '—';
  $('requests').textContent = stats ? number.format(stats.requests) : '—';
  const quality = [];
  if (stats?.approxDown) quality.push(`Оценка: ${bytes(stats.approxDown)}`);
  if (stats?.unknownDown || stats?.unknownUp) {
    quality.push(`Без размера: ↓ ${stats.unknownDown} · ↑ ${stats.unknownUp}`);
  }
  if (stats?.cached) quality.push(`Кеш/304: ${stats.cached}`);
  if (stats?.failed) quality.push(`Ошибки: ${stats.failed}`);
  $('quality').textContent = !stats ? 'Откройте веб-сайт, чтобы начать мониторинг.'
    : quality.join(' · ') || 'Размеры HTTP-тел, без сетевых заголовков.';
  $('limit-progress').hidden = !stats || !settings.limitBytes;
  if (stats && settings.limitBytes) {
    const reached = stats.down + stats.up >= settings.limitBytes;
    $('limit-progress').classList.toggle('reached', reached);
    $('limit-progress').textContent = `${reached ? 'Лимит достигнут' : 'Лимит посещения'}: ${bytes(settings.limitBytes)}`;
  }
  const largest = stats?.largest ?? [];
  $('resources').replaceChildren(...largest.map(item => row(item.label,
    `${labels[item.category]} · ${item.method}${item.status ? ` ${item.status}` : ''}`,
    annotated((item.down ?? 0) + (item.up ?? 0), item.estimated, item.down === null || item.up === null))));
  $('no-resources').hidden = largest.length > 0;
  const categories = Object.entries(stats?.categories ?? {}).sort(([, a], [, b]) => b.down + b.up - a.down - a.up);
  $('categories').replaceChildren(...categories.map(([category, value]) => row(labels[category],
    `Запросы: ${number.format(value.requests)}`, annotated(value.down + value.up, value.estimated, value.unknown))));
  $('no-categories').hidden = categories.length > 0;
  renderChart(visit);
}

function renderHistory(history) {
  const open = new Set([...$('visits').querySelectorAll('details[open]')].map(node => node.dataset.id));
  $('history-count').textContent = number.format(history.length);
  $('no-history').hidden = history.length > 0;
  $('visits').replaceChildren(...history.map(visit => {
    const entry = element('details', undefined, 'visit');
    entry.dataset.id = visit.id;
    entry.open = open.has(visit.id);
    const summary = element('summary');
    const name = element('div');
    name.append(element('span', visit.host, 'resource-name'),
      element('small', `${date.format(visit.startedAt)} · Запросы: ${number.format(visit.requests)}`));
    summary.append(name, element('strong', annotated(visit.down + visit.up,
      visit.approxDown, visit.unknownDown + visit.unknownUp)));
    entry.append(summary, element('p', `Download ${annotated(visit.down, visit.approxDown, visit.unknownDown)} · Upload ${annotated(visit.up, false, visit.unknownUp)}`
      + (visit.unknownDown || visit.unknownUp ? ` · Без размера: ↓ ${visit.unknownDown} / ↑ ${visit.unknownUp}` : '')));
    return entry;
  }));
}

function display(next) {
  model = next;
  document.documentElement.dataset.theme = next.settings.theme;
  $('theme').value = next.settings.theme;
  if (document.activeElement !== $('limit')) $('limit').value = next.settings.limitBytes / 1e6;
  renderVisit(next.visit, next.settings, next.paused);
  const session = next.sessionTotals;
  $('session-total').textContent = annotated(session.down + session.up, session.approxDown,
    session.unknownDown + session.unknownUp);
  $('session-details').textContent = `↓ ${annotated(session.down, session.approxDown, session.unknownDown)} · `
    + `↑ ${annotated(session.up, false, session.unknownUp)} · Запросы: ${number.format(session.requests)}`;
  renderHistory(next.history);
}

async function command(action, value) {
  const request = ++revision;
  try {
    const response = await chrome.runtime.sendMessage({
      kind: 'popup', action, value, tabId, visitId: model?.visit?.id
    });
    if (request !== revision) return;
    if (!response?.ok) throw new Error(response?.error ?? 'Нет ответа от фонового процесса.');
    if (action !== 'snapshot') $('error').hidden = true;
    display(response.result);
  } catch (error) {
    if (request === revision) {
      $('error').textContent = error.message || 'Не удалось получить статистику.';
      $('error').hidden = false;
    }
  }
}

async function change(action, value) {
  if (busy) return;
  busy = true;
  if (model) renderVisit(model.visit, model.settings, model.paused);
  await command(action, value);
  busy = false;
  if (model) renderVisit(model.visit, model.settings, model.paused);
  command('snapshot');
}

function section(history) {
  $('monitor').hidden = history;
  $('history').hidden = !history;
  $('monitor-tab').setAttribute('aria-pressed', String(!history));
  $('history-tab').setAttribute('aria-pressed', String(history));
}

$('monitor-tab').addEventListener('click', () => section(false));
$('history-tab').addEventListener('click', () => section(true));
$('settings-toggle').addEventListener('click', () => {
  $('settings').hidden = !$('settings').hidden;
  $('settings-toggle').setAttribute('aria-expanded', String(!$('settings').hidden));
});
$('theme').addEventListener('change', event => change('theme', event.target.value));
$('limit-form').addEventListener('submit', event => {
  event.preventDefault();
  change('limit', Math.round(Number($('limit').value || 0) * 1e6));
});
$('monitor-toggle').addEventListener('click', () => change('monitor', !model.settings.enabled));
$('site-toggle').addEventListener('click', () => change('site', !model.paused));
$('reset').addEventListener('click', () => change('reset'));

// The popup uses the selected website tab, not the extension's own document.
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
tabId = tab?.id;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[STATE_KEY] || busy) return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { if (!busy) command('snapshot'); }, 50);
});
command('snapshot');
setInterval(() => { if (!$('monitor').hidden) renderChart(model?.visit); }, 5000);
