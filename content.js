// Resource Timing is only a fallback for responses without an observable Content-Length.
// The worker will reject an entry unless it can match it to one webRequest completion.
(() => {
  let pending = [];
  let timer;

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!pending.length) return;
    const entries = pending;
    pending = [];
    try {
      chrome.runtime.sendMessage({ kind: 'timing', entries }).catch(() => {});
    } catch {
      // The extension was reloaded while this document was still open.
    }
  }

  function observe(list) {
    for (const entry of list.getEntries()) {
      if (!entry.responseEnd || entry.workerStart || entry.deliveryType === 'cache' ||
        entry.responseStatus === 304 || entry.encodedBodySize <= 0 ||
        entry.transferSize <= 300 || entry.transferSize < entry.encodedBodySize) continue;
      pending.push({
        url: entry.name, bytes: entry.encodedBodySize,
        start: performance.timeOrigin + entry.startTime, end: performance.timeOrigin + entry.responseEnd
      });
      if (pending.length >= 75) flush();
    }
    if (pending.length && timer === undefined) timer = setTimeout(flush, 150);
  }

  for (const type of ['resource', 'navigation']) {
    if (PerformanceObserver.supportedEntryTypes.includes(type)) {
      new PerformanceObserver(observe).observe({ type, buffered: true });
    }
  }
  addEventListener('pagehide', flush);
})();
