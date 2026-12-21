import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addHop, addTimingBytes, BUCKET_MS, contentLength, initialMetrics, measureHop, rawUpload,
  requestCategory, timingMatches
} from '../metrics.js';
import {
  closeVisit, currentVisit, discardPending, historyFor, loadState, newState, openVisit, pruneState,
  STATE_KEY, trackingEnabled, updateSession
} from '../storage.js';

const length = value => ({ name: 'Content-Length', value: String(value) });
const get = { method: 'GET', uploadLengthAllowed: true };

test('Content-Length rejects conflicting, malformed and transfer-encoded values', () => {
  assert.equal(contentLength([length('120, 120'), length(120)]), 120);
  for (const value of ['3,4', '-1', '+10', '1e3', '9007199254740992', '']) {
    assert.equal(contentLength([length(value)]), null);
  }
  assert.equal(contentLength([length(120), { name: 'Transfer-Encoding', value: 'chunked' }]), null);
  assert.equal(contentLength([length(0)]), 0);
});

test('only provably available raw upload bytes are counted', () => {
  assert.equal(rawUpload({ raw: [{ bytes: new ArrayBuffer(300) }, { bytes: new ArrayBuffer(12) }] }), 312);
  assert.equal(rawUpload({ raw: [{ file: '/internal/file' }] }), null);
  assert.equal(rawUpload({ formData: { key: ['value'] } }), null);
  const post = { method: 'POST', rawUpload: 4096 };
  assert.equal(measureHop(post, { statusCode: 204 }, 'complete').up, 4096);
  assert.equal(measureHop(post, {}, 'error').up, null);
  assert.equal(measureHop({ ...post, upload: 600 }, { statusCode: 200 }, 'complete').up, 600);
});

test('encoded Content-Length counts for 206 but not HEAD, 204, 304, cache, failed or discarded redirects', () => {
  const headers = { responseHeaders: [length(1000)] };
  assert.equal(measureHop(get, { ...headers, statusCode: 206 }, 'complete').down, 1000);
  for (const statusCode of [101, 204, 205, 304]) {
    assert.equal(measureHop(get, { ...headers, statusCode }, 'complete').down, 0);
  }
  assert.equal(measureHop({ ...get, method: 'HEAD' }, { ...headers, statusCode: 200 }, 'complete').down, 0);
  assert.equal(measureHop(get, { ...headers, statusCode: 200, fromCache: true }, 'complete').cached, true);
  assert.equal(measureHop(get, { ...headers, statusCode: 200, fromCache: true }, 'complete').down, 0);
  assert.equal(measureHop(get, { ...headers, statusCode: 200 }, 'error').down, null);
  assert.equal(measureHop(get, { ...headers, statusCode: 302 }, 'redirect').down, null);
  assert.equal(measureHop(get, { responseHeaders: [length(0)], statusCode: 302 }, 'redirect').down, 0);
  assert.equal(measureHop(get, { statusCode: 200 }, 'complete').timingEligible, true);
  assert.equal(requestCategory('xmlhttprequest', [{ name: 'Content-Type', value: 'video/mp4' }]), 'media');
});

test('timing fallback fills an unknown once, preserving upload, grouping and bounded chart', () => {
  const stats = initialMetrics();
  const hop = { id: 'one', category: 'fetch', down: null, up: 12 };
  addHop(stats, hop, { cached: false }, 'complete', 0);
  assert.equal(stats.unknownDown, 1);
  assert.equal(addTimingBytes(stats, hop, 8192, 0), true);
  assert.equal(addTimingBytes(stats, hop, 8192, 0), false);
  assert.equal(stats.approxDown, 8192);
  assert.deepEqual(stats.categories.fetch, { down: 8192, up: 12, requests: 1, estimated: 8192, unknown: 0 });
  assert.deepEqual(stats.largest, [{ ...hop }]);
  assert.equal(stats.unknownDown, 0);
  addHop(stats, { ...hop, id: 'two', down: 10 }, { cached: false }, 'complete', 60 * BUCKET_MS);
  assert.equal(stats.buckets[0], undefined);
  assert.equal(stats.requests, 2);
});

test('timing matching isolates document, frame, tab, URL and request interval', () => {
  const hop = { tabId: 1, frameId: 3, documentId: 'a', url: 'http://site/x', start: 1300, end: 1400 };
  assert.equal(timingMatches({ ...hop, start: 1280 }, hop), true);
  for (const change of [{ tabId: 2 }, { frameId: 4 }, { documentId: 'b' }, { url: 'http://site/y' }, { end: 2000 }]) {
    assert.equal(timingMatches({ ...hop, ...change }, hop), false);
  }
});

test('separates visits of the same host by tab and retains only a bounded archive', () => {
  const state = newState('session');
  const first = openVisit(state, 1, 'site.test', 0);
  const second = openVisit(state, 2, 'site.test', 0);
  assert.notEqual(first.id, second.id);
  state.settings.sites = { ['constructor']: true };
  assert.equal(trackingEnabled(state, 'constructor'), false);
  assert.equal(trackingEnabled(state, 'toString'), true);
  state.pending['1'] = { visitId: first.id };
  state.pending['2'] = { visitId: second.id };
  discardPending(state, r => r.visitId === first.id);
  assert.deepEqual(Object.keys(state.pending), ['2']);
  closeVisit(state, 1, 1);
  for (let i = 1; i <= 82; i++) {
    const visit = openVisit(state, 1, 'site.test', i);
    visit.stats.requests = 1;
    closeVisit(state, 1, i + 1);
  }
  pruneState(state, 100);
  assert.equal(historyFor(state).length, 80);
  assert.equal(Object.keys(state.visits).length, 81);
  assert.equal(currentVisit(state, 2), second);
});

test('worker restart keeps active visits and pending requests; browser restart archives them', async () => {
  const stored = newState('original');
  const visit = openVisit(stored, 7, 'example.test', 42);
  visit.stats.down = 1234;
  visit.stats.requests = 1;
  updateSession(stored, visit.stats);
  stored.documents.document = visit.id;
  stored.pending['17'] = { visitId: visit.id, start: 43 };
  let token = 'original';
  globalThis.chrome = {
    storage: {
      local: { get: async () => ({ [STATE_KEY]: structuredClone(stored) }) },
      session: {
        get: async key => ({ [key]: token }),
        set: async value => { token = Object.values(value)[0]; }
      }
    }
  };
  try {
    const sameSession = await loadState();
    assert.equal(currentVisit(sameSession, 7).id, visit.id);
    assert.deepEqual(sameSession.pending, stored.pending);
    assert.equal(sameSession.sessionTotals.down, 1234);

    token = undefined;
    const nextSession = await loadState();
    assert.notEqual(nextSession.browserSession, stored.browserSession);
    assert.equal(nextSession.browserSession, token);
    assert.equal(currentVisit(nextSession, 7), undefined);
    assert.equal(historyFor(nextSession)[0].down, 1234);
    assert.deepEqual(nextSession.pending, {});
    assert.deepEqual(nextSession.documents, {});
    assert.equal(nextSession.sessionTotals.down, 0);
  } finally {
    delete globalThis.chrome;
  }
});
