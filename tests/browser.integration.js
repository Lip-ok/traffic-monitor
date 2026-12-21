import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { STATE_KEY } from '../storage.js';
import { compressedBytes, fixture } from './fixture.js';

const extensionPath = fileURLToPath(new URL('../', import.meta.url));

async function eventually(fn, predicate, label) {
  const end = Date.now() + 7000;
  let value;
  do {
    value = await fn();
    if (predicate(value)) return value;
    await delay(80);
  } while (Date.now() < end);
  assert.fail(label + ': ' + JSON.stringify(value));
}

test('real Chromium: counters, fallback, cache, history and popup controls', { timeout: 65_000 }, async () => {
  const server = await fixture();
  const profile = await mkdtemp(join(tmpdir(), 'traffic-monitor-chrome-'));
  let context;
  let worker;
  async function launch() {
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`]
    });
    context.on('console', message => {
      if (message.type() === 'error' && message.text().includes('Traffic Monitor')) console.error(message.text());
    });
    worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    await worker.evaluate(() => chrome.runtime.id);
  }
  const state = () => worker.evaluate(async key => (await chrome.storage.local.get(key))[key], STATE_KEY);
  const active = async tabId => {
    const data = await state();
    return data?.visits[data.tabs[tabId]];
  };
  const tabIdFor = async url => {
    const tabs = await eventually(() => worker.evaluate(() => chrome.tabs.query({})),
      list => list.some(tab => tab.url === url), `вкладка ${url}`);
    return tabs.find(tab => tab.url === url).id;
  };
  const fetchBytes = (page, url, upload = false) => page.evaluate(async ({ url, upload }) => {
    const response = await fetch(url, upload ? { method: 'POST', body: new Uint8Array(4096) } : {});
    return { status: response.status, size: (await response.arrayBuffer()).byteLength };
  }, { url, upload });
  const waitRequests = (tabId, count) => eventually(() => active(tabId),
    visit => visit?.stats.requests >= count, `ожидалось ${count} HTTP-запросов`);
  try {
    await launch();
    const page = context.pages()[0];
    await page.goto(`${server.origin}/`);
    const id = await tabIdFor(page.url());
    const base = (await waitRequests(id, 1)).stats;
    assert.ok(base.down > 0);

    assert.deepEqual(await fetchBytes(page, '/sized?token=not-stored'), { status: 200, size: 8192 });
    assert.equal((await waitRequests(id, base.requests + 1)).stats.down - base.down, 8192);
    assert.equal(await fetchBytes(page, '/upload', true).then(r => r.status), 204);
    assert.equal((await waitRequests(id, base.requests + 2)).stats.up, 4096);
    await fetchBytes(page, '/gzip');
    let visit = await waitRequests(id, base.requests + 3);
    assert.equal(visit.stats.down - base.down, 8192 + compressedBytes);
    await fetchBytes(page, '/stream');
    visit = await eventually(() => active(id), v => v?.stats.approxDown === 8192, 'оценка chunked-ответа');
    assert.equal(visit.stats.down - base.down, 16_384 + compressedBytes);
    assert.equal(visit.stats.unknownDown, 0);
    assert.ok(!JSON.stringify(await state()).includes('not-stored'));

    await fetchBytes(page, '/cache');
    visit = await waitRequests(id, visit.stats.requests + 1);
    const afterFirstCache = visit.stats.down;
    await fetchBytes(page, '/cache');
    await fetchBytes(page, '/redirect');
    visit = await eventually(() => active(id), v => v?.stats.redirects === 1, 'учёт редиректа');
    assert.equal(visit.stats.down, afterFirstCache + 8192);
    await fetchBytes(page, '/validate');
    visit = await waitRequests(id, visit.stats.requests + 1);
    const afterFirstValidate = visit.stats.down;
    await fetchBytes(page, '/validate');
    visit = await waitRequests(id, visit.stats.requests + 1);
    assert.equal(visit.stats.down, afterFirstValidate);
    assert.ok(visit.stats.cached >= 1);

    await assert.rejects(fetchBytes(page, '/abort'));
    visit = await eventually(() => active(id), v => v?.stats.failed === 1, 'прерванный ответ');
    assert.equal(visit.stats.down, afterFirstValidate);
    assert.equal(visit.stats.unknownDown, 1);

    const other = await context.newPage();
    await other.goto(`${server.origin}/?second`);
    const secondId = await tabIdFor(other.url());
    const separate = await waitRequests(secondId, 1);
    assert.notEqual(visit.id, separate.id);
    assert.equal(separate.stats.up, 0);
    await page.bringToFront();

    const popupUrl = new URL('popup.html', worker.url()).href;
    await worker.evaluate(async url => chrome.tabs.create({ url, active: false }), popupUrl);
    const popup = await eventually(() => context.pages().find(p => p.url() === popupUrl),
      Boolean, 'popup');
    await popup.locator('#site').getByText('127.0.0.1').waitFor();
    assert.match(await popup.locator('#upload').textContent(), /4,1 KB/);
    await popup.locator('#monitor-toggle').click();
    await popup.locator('#status-text').getByText('Остановлено').waitFor();
    await fetchBytes(page, '/sized');
    await popup.locator('#monitor-toggle').click();
    await popup.locator('#status-text').getByText('Активно').waitFor();
    assert.equal((await active(id)).stats.down, afterFirstValidate);

    await popup.locator('#site-toggle').click();
    await popup.locator('#status-text').getByText('Пауза').waitFor();
    await fetchBytes(page, '/sized');
    await fetchBytes(other, '/sized');
    await popup.locator('#site-toggle').click();
    await popup.locator('#status-text').getByText('Активно').waitFor();
    assert.equal((await active(secondId)).stats.down, separate.stats.down);
    assert.equal((await active(id)).stats.down, afterFirstValidate);

    await popup.locator('#reset').click();
    await eventually(() => active(id), v => v?.stats.requests === 0, 'сброс вкладки');
    let session = (await state()).sessionTotals;
    assert.equal(session.down, separate.stats.down);
    assert.equal(session.up, 0);
    await popup.locator('#settings-toggle').click();
    assert.equal((await popup.locator('body').boundingBox()).width, 540);
    await popup.setViewportSize({ width: 320, height: 600 });
    const narrow = await popup.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      return {
        fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        metricsWrap: rect('.metric:last-child').top >= rect('.metric:first-child').bottom,
        settingsFit: rect('.limit-controls button').right <= rect('#settings').right
      };
    });
    assert.deepEqual(narrow, { fits: true, metricsWrap: true, settingsFit: true });
    await popup.locator('#theme').selectOption('dark');
    await eventually(() => state(), s => s?.settings.theme === 'dark', 'сохранение темы');
    await popup.locator('#limit').fill('0.009');
    await popup.locator('#limit-form button').click();
    await eventually(() => state(), s => s?.settings.limitBytes === 9000, 'сохранение лимита');
    await fetchBytes(page, '/sized');
    await fetchBytes(page, '/sized');
    visit = await eventually(() => active(id), v => v?.notified === true, 'срабатывание лимита');
    assert.equal(visit.stats.down, 16_384);

    await page.goto(`${server.origin}/cross`);
    const redirected = await eventually(() => active(id),
      v => v?.host === 'localhost' && v.stats.requests > 0, 'посещение после межсайтового редиректа');
    assert.notEqual(redirected.id, visit.id);
    await page.evaluate(src => new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.onload = resolve;
      frame.src = src;
      document.body.append(frame);
    }), `${server.origin}/?embedded`);
    const embedded = page.frames().find(frame => frame.url().endsWith('?embedded'));
    const framed = await waitRequests(id, redirected.stats.requests + 1);
    await fetchBytes(embedded, '/sized');
    const withFrame = await waitRequests(id, framed.stats.requests + 1);
    assert.equal(withFrame.stats.down - framed.stats.down, 8192);
    await page.evaluate(async url => (await fetch(url, { headers: { 'X-Traffic-Test': 'one' } })).arrayBuffer()
      .then(data => data.byteLength), `${server.origin}/cors`);
    const cors = await waitRequests(id, withFrame.stats.requests + 2);
    assert.equal(cors.stats.down - withFrame.stats.down, 8192);
    await popup.locator('#history-tab').click();
    await popup.locator('#visits').getByText('127.0.0.1').first().waitFor();
    assert.notEqual(await popup.locator('#session-total').textContent(), '0 B');
    await context.close();
    context = undefined;

    await launch();
    const restartedPage = await context.newPage();
    await restartedPage.goto(`${server.origin}/?restart`);
    const restartedId = await tabIdFor(restartedPage.url());
    const restarted = await waitRequests(restartedId, 1);
    assert.notEqual(restarted.id, redirected.id);
    const restored = await state();
    session = restored.sessionTotals;
    assert.equal(session.down, restarted.stats.down);
    assert.equal(session.requests, restarted.stats.requests);
    assert.equal(restored.settings.theme, 'dark');
    assert.equal(restored.settings.limitBytes, 9000);
    assert.notEqual(restored.visits[redirected.id].endedAt, null);
  } finally {
    await context?.close();
    await server.close();
    await rm(profile, { recursive: true, force: true });
  }
});
