export const BUCKET_MS = 20_000;
export const BUCKETS = 60;
const TOP_COUNT = 15;

export function httpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function headerValues(headers, name) {
  return (headers ?? []).filter(h => h.name.toLowerCase() === name)
    .map(h => h.value ?? '');
}

export function contentLength(headers) {
  if (headerValues(headers, 'transfer-encoding').length) return null;
  const parts = headerValues(headers, 'content-length').flatMap(value => value.split(','));
  if (!parts.length || parts.some(value => !/^\d+$/.test(value.trim()))) return null;
  const nums = parts.map(Number);
  return Number.isSafeInteger(nums[0]) && nums.every(n => n === nums[0]) ? nums[0] : null;
}

export function rawUpload(body) {
  if (!body?.raw?.length || body.error) return null;
  let bytes = 0;
  for (const chunk of body.raw) {
    if (chunk.file || !Number.isSafeInteger(chunk.bytes?.byteLength)) return null;
    bytes += chunk.bytes.byteLength;
  }
  return bytes;
}

export function requestCategory(type, headers) {
  const mime = headerValues(headers, 'content-type')[0]?.split(';')[0].trim().toLowerCase() ?? '';
  if (type === 'main_frame' || type === 'sub_frame') return 'document';
  if (type === 'image' || mime.startsWith('image/')) return 'image';
  if (type === 'media' || /^(audio|video)\//.test(mime)) return 'media';
  if (type === 'script' || /\/(javascript|ecmascript)$/.test(mime)) return 'script';
  if (type === 'stylesheet' || mime === 'text/css') return 'style';
  if (type === 'font' || mime.startsWith('font/') || /^application\/(font|x-font)/.test(mime)) return 'font';
  return type === 'xmlhttprequest' ? 'fetch' : 'other';
}

// null means unknown. Zero means no HTTP body was counted for this direction.
export function measureHop(request, result, outcome) {
  const { statusCode: status, fromCache, responseHeaders } = result;
  if (fromCache) return { down: 0, up: 0, cached: true, timingEligible: false };
  const noDownload = request.method === 'HEAD' || status < 200 || [204, 205, 304].includes(status);
  const declared = contentLength(responseHeaders);
  const down = noDownload ? 0
    : outcome === 'complete' || (outcome === 'redirect' && declared === 0) ? declared : null;
  const up = request.upload ?? request.rawUpload
    ?? (/^(GET|HEAD)$/.test(request.method) && request.uploadLengthAllowed ? 0 : null);
  return {
    down, up: outcome === 'error' && up !== 0 ? null : up,
    cached: status === 304,
    timingEligible: outcome === 'complete' && down === null && status >= 200
  };
}

export function initialMetrics() {
  return {
    down: 0, up: 0, approxDown: 0, unknownDown: 0, unknownUp: 0,
    requests: 0, cached: 0, failed: 0, redirects: 0,
    categories: {}, largest: [], buckets: {}
  };
}

function addBytes(stats, item, down, up, time) {
  stats.down += down;
  stats.up += up;
  const category = stats.categories[item.category];
  category.down += down;
  category.up += up;
  if (!down && !up) return;
  const slot = Math.floor(time / BUCKET_MS);
  const bucket = stats.buckets[slot] ??= { down: 0, up: 0 };
  bucket.down += down;
  bucket.up += up;
  const newest = Math.max(slot, ...Object.keys(stats.buckets).map(Number));
  for (const key of Object.keys(stats.buckets)) {
    if (Number(key) <= newest - BUCKETS) delete stats.buckets[key];
  }
  const index = stats.largest.findIndex(resource => resource.id === item.id);
  if (index >= 0) stats.largest.splice(index, 1);
  stats.largest.push({ ...item });
  stats.largest.sort((a, b) => (b.down ?? 0) + (b.up ?? 0) - (a.down ?? 0) - (a.up ?? 0));
  stats.largest.length = Math.min(stats.largest.length, TOP_COUNT);
}

export function addHop(stats, item, measurement, outcome, time) {
  const category = stats.categories[item.category] ??= { down: 0, up: 0, requests: 0, unknown: 0, estimated: 0 };
  category.requests++;
  category.unknown += Number(item.down === null) + Number(item.up === null);
  stats.requests++;
  stats.cached += Number(measurement.cached);
  stats.failed += Number(outcome === 'error');
  stats.redirects += Number(outcome === 'redirect');
  stats.unknownDown += Number(item.down === null);
  stats.unknownUp += Number(item.up === null);
  addBytes(stats, item, item.down ?? 0, item.up ?? 0, time);
}

// Called only for a unique, previously unknown response body.
export function addTimingBytes(stats, item, bytes, time) {
  if (item.down !== null) return false;
  item.down = bytes;
  item.estimated = true;
  stats.unknownDown--;
  stats.approxDown += bytes;
  stats.categories[item.category].unknown--;
  stats.categories[item.category].estimated += bytes;
  addBytes(stats, item, bytes, 0, time);
  return true;
}

const MATCH_MS = 250;
export function timingMatches(timing, hop) {
  return timing.tabId === hop.tabId && timing.frameId === hop.frameId && timing.url === hop.url
    && (!hop.documentId || hop.documentId === timing.documentId)
    && Math.abs(timing.start - hop.start) <= MATCH_MS
    && Math.abs(timing.end - hop.end) <= MATCH_MS;
}
