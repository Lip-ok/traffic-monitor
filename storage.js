import { initialMetrics } from './metrics.js';

export const STATE_KEY = 'trafficMonitorV1';
const SESSION_KEY = 'trafficMonitorSession';
const HISTORY_LIMIT = 80;
const PENDING_LIMIT = 2048;
const DOCUMENT_LIMIT = 1024;
const MAX_PENDING_MS = 6 * 60 * 60 * 1000;

const totals = () => ({ down: 0, up: 0, approxDown: 0, unknownDown: 0, unknownUp: 0, requests: 0 });

export function updateSession(state, delta, sign = 1) {
  for (const key of Object.keys(state.sessionTotals)) {
    state.sessionTotals[key] += (delta[key] ?? 0) * sign;
  }
}

export function newState(browserSession) {
  return {
    browserSession,
    settings: { enabled: true, sites: {}, limitBytes: 0, theme: 'system' },
    sessionTotals: totals(),
    visits: {}, tabs: {}, documents: {}, pending: {}
  };
}

export async function loadState() {
  const [stored, session] = await Promise.all([
    chrome.storage.local.get(STATE_KEY), chrome.storage.session.get(SESSION_KEY)
  ]);
  let token = session[SESSION_KEY];
  if (!token) {
    token = crypto.randomUUID();
    await chrome.storage.session.set({ [SESSION_KEY]: token });
  }
  const state = stored[STATE_KEY] ?? newState(token);
  if (state.browserSession !== token) {
    // tabId, documentId and requestId are not identities across browser sessions.
    for (const visit of Object.values(state.visits)) {
      visit.endedAt ??= visit.lastSeenAt;
    }
    Object.assign(state, {
      browserSession: token, sessionTotals: totals(), tabs: {}, documents: {}, pending: {}
    });
  }
  return state;
}

export function saveState(state) {
  return chrome.storage.local.set({ [STATE_KEY]: state });
}

export function currentVisit(state, tabId) {
  return state.visits[state.tabs[tabId]];
}

export function closeVisit(state, tabId, time) {
  const visit = currentVisit(state, tabId);
  if (!visit) return false;
  visit.endedAt = Math.max(visit.startedAt, time);
  delete state.tabs[tabId];
  return true;
}

export function openVisit(state, tabId, host, time) {
  closeVisit(state, tabId, time);
  const id = crypto.randomUUID();
  const visit = {
    id, host, startedAt: time, lastSeenAt: time, endedAt: null, documentId: null,
    generation: 0, notified: false, stats: initialMetrics()
  };
  state.tabs[tabId] = id;
  state.visits[id] = visit;
  return visit;
}

export function trackingEnabled(state, host) {
  return state.settings.enabled && !sitePaused(state, host);
}

export function sitePaused(state, host) {
  return Object.hasOwn(state.settings.sites, host);
}

export function discardPending(state, predicate) {
  for (const [id, request] of Object.entries(state.pending)) {
    if (predicate(request)) delete state.pending[id];
  }
}

export function pruneState(state, now = Date.now()) {
  const pending = Object.entries(state.pending);
  for (const [id, request] of pending) {
    if (request.start < now - MAX_PENDING_MS) delete state.pending[id];
  }
  const recent = pending.filter(([id]) => Object.hasOwn(state.pending, id));
  if (recent.length > PENDING_LIMIT) {
    recent.sort((a, b) => a[1].start - b[1].start);
    for (const [id] of recent.slice(0, -PENDING_LIMIT)) delete state.pending[id];
  }
  const active = new Set(Object.values(state.tabs));
  const inFlight = new Set(Object.values(state.pending).map(r => r.visitId));
  const archived = Object.values(state.visits).filter(visit => !active.has(visit.id))
    .sort((a, b) => (b.endedAt ?? b.lastSeenAt) - (a.endedAt ?? a.lastSeenAt));
  let retained = 0;
  for (const visit of archived) {
    if (visit.stats.requests && ++retained <= HISTORY_LIMIT) continue;
    if (!inFlight.has(visit.id)) delete state.visits[visit.id];
  }
  for (const [id, visitId] of Object.entries(state.documents)) {
    if (!Object.hasOwn(state.visits, visitId)) delete state.documents[id];
  }
  const docs = Object.keys(state.documents);
  if (docs.length > DOCUMENT_LIMIT) {
    for (const id of docs.slice(0, -DOCUMENT_LIMIT)) delete state.documents[id];
  }
}

export function historyFor(state, currentId) {
  return Object.values(state.visits).filter(v => v.endedAt !== null && v.id !== currentId && v.stats.requests)
    .sort((a, b) => b.endedAt - a.endedAt).slice(0, HISTORY_LIMIT).map(v => ({
      id: v.id, host: v.host, startedAt: v.startedAt, endedAt: v.endedAt,
      down: v.stats.down, up: v.stats.up, approxDown: v.stats.approxDown,
      requests: v.stats.requests, unknownDown: v.stats.unknownDown, unknownUp: v.stats.unknownUp
    }));
}
