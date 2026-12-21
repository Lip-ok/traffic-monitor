import {
  addHop, addTimingBytes, contentLength, httpUrl, initialMetrics, measureHop,
  rawUpload, requestCategory, timingMatches
} from './metrics.js';
import {
  closeVisit, currentVisit, discardPending, historyFor, loadState, openVisit,
  pruneState, saveState, sitePaused, trackingEnabled, updateSession
} from './storage.js';

const httpFilter = { urls: ['http://*/*', 'https://*/*'] };
const SAVE_MS = 400;
const TIMING_DELAY = 550;
const TIMING_TTL = 10_000;
const TIMING_CAP = 600;
const MAX_LIMIT = 1024 ** 4;
let state;
let saveTimer;
let timingTimer;
let queue = Promise.resolve();
let hops = [];
let timings = [];

// All events (including the first event after a worker wakeup) see the same state in event order.
function serialize(task) {
  const result = queue.then(async () => {
    state ??= await loadState();
    return task();
  });
  queue = result.catch(error => console.error('Traffic Monitor:', error));
  return result;
}

function dirty() {
  if (saveTimer !== undefined) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    serialize(() => flush());
  }, SAVE_MS);
}

async function flush() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  pruneState(state);
  try {
    await saveState(state);
  } catch (error) {
    dirty();
    throw error;
  }
}

function notifyLimit(visit) {
  const limit = state.settings.limitBytes;
  if (!limit || visit.notified || !trackingEnabled(state, visit.host) || visit.stats.down + visit.stats.up < limit) return;
  visit.notified = true;
  chrome.notifications.create(`traffic-${visit.id}`, {
    type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title: 'Достигнут лимит трафика',
    message: `${visit.host}: учтённый трафик достиг установленного лимита для посещения.`
  }).catch(error => console.warn('Traffic Monitor notification:', error));
}

function visitForTabUrl(tabId, value, time) {
  const url = httpUrl(value);
  const current = currentVisit(state, tabId);
  if (!url) {
    if (closeVisit(state, tabId, time)) dirty();
    return undefined;
  }
  if (current?.host === url.hostname) return current;
  const visit = openVisit(state, tabId, url.hostname, time);
  dirty();
  return visit;
}

async function begin(details, uploaded) {
  const { tabId, requestId, type, timeStamp, documentId, parentDocumentId } = details;
  if (tabId < 0 || state.pending[requestId]) return;
  let visit;
  if (type === 'main_frame') {
    const host = httpUrl(details.url)?.hostname;
    if (!host) return;
    const current = currentVisit(state, tabId);
    if (current?.navigationId === requestId && current.host === host) visit = current;
    else {
      visit = openVisit(state, tabId, host, timeStamp);
      visit.navigationId = requestId;
      dirty();
    }
  } else {
    visit = state.visits[state.documents[documentId] ?? state.documents[parentDocumentId]]
      ?? currentVisit(state, tabId);
    if (!visit) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab) visit = visitForTabUrl(tabId, tab.url, timeStamp);
    }
  }
  if (!visit || !trackingEnabled(state, visit.host)) return;
  state.pending[requestId] = {
    visitId: visit.id, generation: visit.generation, method: details.method, start: timeStamp,
    rawUpload: uploaded, upload: null, uploadLengthAllowed: true
  };
  dirty();
}

function captureHeaders(requestId, length, hasBodyHeader) {
  const request = state.pending[requestId];
  if (!request) return;
  request.upload = length;
  request.uploadLengthAllowed = !hasBodyHeader;
  dirty();
}

function finish(details, outcome) {
  const request = state.pending[details.requestId];
  const visit = request && state.visits[request.visitId];
  const eligible = visit && visit.generation === request.generation && trackingEnabled(state, visit.host);
  const end = details.timeStamp;
  let item;
  let measurement;
  if (request) {
    delete state.pending[details.requestId];
    dirty();
  }
  if (eligible) {
    measurement = measureHop(request, details, outcome);
    const url = httpUrl(details.url);
    item = {
      id: crypto.randomUUID(),
      label: url ? `${url.hostname}${url.port ? `:${url.port}` : ''}${url.pathname}`.slice(0, 180) : 'Ресурс',
      category: requestCategory(details.type, details.responseHeaders), method: request.method,
      status: details.statusCode ?? null, down: measurement.down, up: measurement.up
    };
    addHop(visit.stats, item, measurement, outcome, end);
    updateSession(state, {
      down: item.down, up: item.up, unknownDown: Number(item.down === null),
      unknownUp: Number(item.up === null), requests: 1
    });
    visit.lastSeenAt = Math.max(visit.lastSeenAt, end);
    notifyLimit(visit);
  }
  // Keep known responses too: they must block estimates from ambiguous matches.
  if (request && outcome === 'complete') {
    const url = httpUrl(details.url);
    if (!url) return;
    url.hash = '';
    hops.push({
      tabId: details.tabId, frameId: details.frameId, url: url.href,
      documentId: details.type.endsWith('_frame') ? undefined : details.documentId,
      start: request.start, end, seen: Date.now(), item, visitId: request.visitId,
      generation: request.generation, eligible: measurement?.timingEligible
    });
    hops = hops.slice(-TIMING_CAP);
    if (timings.length) scheduleTiming();
  }
}

function scheduleTiming() {
  if (timingTimer !== undefined) return;
  timingTimer = setTimeout(() => {
    timingTimer = undefined;
    serialize(reconcileTiming);
  }, TIMING_DELAY);
}

function reconcileTiming() {
  const now = Date.now();
  hops = hops.filter(hop => now - hop.seen < TIMING_TTL);
  timings = timings.filter(timing => now - timing.seen < TIMING_TTL);
  for (const timing of timings) {
    if (timing.used || now - timing.seen < TIMING_DELAY - 20) continue;
    const matches = hops.filter(hop => timingMatches(timing, hop));
    if (matches.length !== 1) continue;
    const hop = matches[0];
    if (timings.filter(other => timingMatches(other, hop)).length !== 1) continue;
    timing.used = true;
    const visit = state.visits[hop.visitId];
    if (!hop.eligible || visit?.generation !== hop.generation || !trackingEnabled(state, visit.host)) continue;
    if (addTimingBytes(visit.stats, hop.item, timing.bytes, hop.end)) {
      updateSession(state, { down: timing.bytes, approxDown: timing.bytes, unknownDown: -1 });
      dirty();
      notifyLimit(visit);
    }
  }
  if (timings.some(t => !t.used && now - t.seen < TIMING_DELAY - 20)) scheduleTiming();
}

function recordTiming(entries, sender) {
  if (!Array.isArray(entries) || !sender.tab || !httpUrl(sender.url)) return;
  const seen = Date.now();
  for (const entry of entries.slice(0, 80)) {
    if (!entry || typeof entry.url !== 'string' || entry.url.length > 4096) continue;
    const url = httpUrl(entry.url);
    if (!url || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 ||
      !Number.isFinite(entry.start) || !Number.isFinite(entry.end) ||
      entry.start > entry.end || Math.abs(seen - entry.end) > TIMING_TTL) continue;
    url.hash = '';
    timings.push({
      tabId: sender.tab.id, frameId: sender.frameId, documentId: sender.documentId,
      url: url.href, start: entry.start, end: entry.end, bytes: entry.bytes, seen
    });
  }
  timings = timings.slice(-TIMING_CAP);
  if (timings.length) scheduleTiming();
}

chrome.webRequest.onBeforeRequest.addListener(details => {
  // Extract only the byte count. Do not retain the body in the event queue.
  const { requestBody, ...metadata } = details;
  const uploaded = rawUpload(requestBody);
  serialize(() => begin(metadata, uploaded));
}, httpFilter, ['requestBody']);
chrome.webRequest.onBeforeSendHeaders.addListener(details => {
  const { requestId } = details;
  const headers = details.requestHeaders ?? [];
  const bodyHeaders = headers.filter(h => /^(content-length|transfer-encoding)$/i.test(h.name));
  const preflight = details.method === 'OPTIONS'
    && headers.some(h => h.name.toLowerCase() === 'access-control-request-method');
  const length = preflight ? 0 : contentLength(bodyHeaders);
  const hasBodyHeader = bodyHeaders.length > 0;
  serialize(() => captureHeaders(requestId, length, hasBodyHeader));
}, httpFilter, ['requestHeaders', 'extraHeaders']);
chrome.webRequest.onCompleted.addListener(details => {
  serialize(() => finish(details, 'complete'));
}, httpFilter, ['responseHeaders']);
chrome.webRequest.onBeforeRedirect.addListener(details => {
  serialize(() => finish(details, 'redirect'));
}, httpFilter, ['responseHeaders']);
chrome.webRequest.onErrorOccurred.addListener(details => {
  serialize(() => finish(details, 'error'));
}, httpFilter);

chrome.webNavigation.onCommitted.addListener(details => serialize(() => {
  const { tabId, frameId, documentId, parentDocumentId, timeStamp } = details;
  if (!httpUrl(details.url) && frameId === 0) {
    visitForTabUrl(tabId, details.url, timeStamp);
    return;
  }
  // Prerendered pages must not replace the visible document's visit.
  if (details.documentLifecycle && details.documentLifecycle !== 'active') return;
  let visit;
  if (frameId === 0) {
    visit = visitForTabUrl(tabId, details.url, timeStamp);
    if (visit.documentId && visit.documentId !== documentId) {
      visit = openVisit(state, tabId, visit.host, timeStamp);
    }
    visit.documentId = documentId;
  } else {
    visit = state.visits[state.documents[parentDocumentId]] ?? currentVisit(state, tabId);
  }
  if (visit && documentId) state.documents[documentId] = visit.id;
  dirty();
}));

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url !== undefined) serialize(() => visitForTabUrl(tabId, change.url, Date.now()));
});
function tabClosed(tabId) {
  if (closeVisit(state, tabId, Date.now())) dirty();
}
chrome.tabs.onRemoved.addListener(tabId => serialize(() => tabClosed(tabId)));
chrome.tabs.onReplaced.addListener((_, removed) => serialize(() => tabClosed(removed)));

async function snapshot(tabId) {
  const tab = Number.isInteger(tabId) ? await chrome.tabs.get(tabId).catch(() => null) : null;
  const visit = tab ? visitForTabUrl(tabId, tab.pendingUrl ?? tab.url, Date.now()) : undefined;
  return {
    visit: visit ?? null,
    paused: visit ? sitePaused(state, visit.host) : false,
    settings: {
      enabled: state.settings.enabled, limitBytes: state.settings.limitBytes, theme: state.settings.theme
    },
    sessionTotals: state.sessionTotals,
    history: historyFor(state, visit?.id)
  };
}

async function popupCommand(message) {
  const { tabId, action, value, visitId } = message;
  if (action === 'snapshot') return snapshot(tabId);
  if (action === 'monitor' && typeof value === 'boolean') {
    state.settings.enabled = value;
    if (!value) {
      state.pending = {};
      hops = [];
      timings = [];
    } else {
      for (const id of Object.values(state.tabs)) notifyLimit(state.visits[id]);
    }
  } else if (action === 'theme' && ['system', 'light', 'dark'].includes(value)) {
    state.settings.theme = value;
  } else if (action === 'limit' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_LIMIT) {
    if (value !== state.settings.limitBytes) {
      state.settings.limitBytes = value;
      for (const id of Object.values(state.tabs)) {
        state.visits[id].notified = false;
        notifyLimit(state.visits[id]);
      }
    }
  } else if (action === 'site' || action === 'reset') {
    const { visit } = await snapshot(tabId);
    if (!visit || visit.id !== visitId) throw new Error('Вкладка уже перешла на другую страницу.');
    if (action === 'site' && typeof value === 'boolean') {
      if (value) {
        state.settings.sites = { ...state.settings.sites, [visit.host]: true };
        discardPending(state, r => state.visits[r.visitId]?.host === visit.host);
        hops = hops.filter(hop => state.visits[hop.visitId]?.host !== visit.host);
      } else {
        delete state.settings.sites[visit.host];
        for (const id of Object.values(state.tabs)) {
          if (state.visits[id].host === visit.host) notifyLimit(state.visits[id]);
        }
      }
    } else if (action === 'reset') {
      updateSession(state, visit.stats, -1);
      visit.stats = initialMetrics();
      visit.generation++;
      visit.notified = false;
      discardPending(state, r => r.visitId === visit.id);
    } else {
      throw new Error('Недопустимая настройка сайта.');
    }
  } else {
    throw new Error('Неизвестная команда или недопустимое значение.');
  }
  await flush();
  return snapshot(tabId);
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.kind === 'timing' && sender.tab) {
    serialize(() => recordTiming(message.entries, sender));
    return false;
  }
  if (message?.kind !== 'popup' || sender.url !== chrome.runtime.getURL('popup.html')) return false;
  serialize(() => popupCommand(message)).then(
    result => respond({ ok: true, result }),
    error => respond({ ok: false, error: error.message })
  );
  return true;
});
