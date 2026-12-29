// 服务商官方公开状态页轻量轮询。仅使用 Node 内置 fetch，带短超时和本地缓存，失败静默降级为状态未知。
import fs from 'node:fs';
import path from 'node:path';
import { agentOf, labelOf } from '../../src/agents/index.mjs';

export const DEFAULT_TTL_MS = 5 * 60_000;
export const DEFAULT_TIMEOUT_MS = 4000;
export const FAILURE_RETRY_MS = 60_000;

const LEVEL_TEXT = {
  ok: '正常',
  degraded: '部分降级',
  outage: '服务中断',
  unknown: '状态未知',
};

const STATUSPAGE_LEVEL = {
  none: 'ok',
  minor: 'degraded',
  maintenance: 'degraded',
  major: 'outage',
  critical: 'outage',
};

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value) => String(value ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

export function safeStatusUrl(url, { allowLoopbackHttp = false } = {}) {
  if (typeof url !== 'string' || !url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') return parsed.href;
    if (allowLoopbackHttp && parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
      return parsed.href;
    }
    return null;
  } catch { return null; }
}

export function parseStatuspage(data) {
  const indicator = isObject(data?.status) ? data.status.indicator : null;
  const level = typeof indicator === 'string' && Object.hasOwn(STATUSPAGE_LEVEL, indicator) ? STATUSPAGE_LEVEL[indicator] : 'unknown';
  const description = cleanText(data?.status?.description);
  return { level, text: LEVEL_TEXT[level], description: level === 'unknown' ? '' : description };
}

export function parseGcpIncidents(data, servicePattern = null) {
  if (!Array.isArray(data)) return { level: 'unknown', text: LEVEL_TEXT.unknown, description: '' };
  let matcher = null;
  if (typeof servicePattern === 'string' && servicePattern) {
    try { matcher = new RegExp(servicePattern, 'i'); } catch { matcher = null; }
  }
  const active = data.filter((item) => isObject(item) && !item.end).filter((item) => {
    if (!matcher) return true;
    const products = Array.isArray(item.affected_products) ? item.affected_products.map((p) => p?.title).filter(Boolean).join(' ') : '';
    return matcher.test([item.service_name, products, item.external_desc].filter(Boolean).join(' '));
  });
  if (!active.length) return { level: 'ok', text: LEVEL_TEXT.ok, description: '无进行中故障' };
  const severe = active.find((item) => item.severity === 'high' || item.status_impact === 'SERVICE_OUTAGE');
  const picked = severe ?? active[0];
  const level = severe ? 'outage' : 'degraded';
  return { level, text: LEVEL_TEXT[level], description: cleanText(picked.external_desc || picked.service_name || '') };
}

export function parseProviderPayload(format, data, source) {
  if (format === 'gcp-incidents') return parseGcpIncidents(data, source?.servicePattern);
  return parseStatuspage(data);
}

/** 按工具清单和配置解析要查的状态源。默认读各家适配器里的 statusPage，支持配置关闭或覆盖。 */
export function resolveStatusSources(tools, config = {}) {
  const settings = isObject(config) ? config : {};
  if (settings.enabled === false) return [];
  const overrides = isObject(settings.sources) ? settings.sources : {};
  const seen = new Set();
  const out = [];
  for (const tool of tools) {
    if (typeof tool !== 'string' || !tool || seen.has(tool)) continue;
    seen.add(tool);
    if (Object.hasOwn(overrides, tool) && overrides[tool] === false) continue;
    const base = agentOf(tool).statusPage;
    const custom = isObject(overrides[tool]) ? overrides[tool] : null;
    if (!base && !custom) continue;
    const merged = { ...(base ?? {}), ...(custom ?? {}) };
    const url = safeStatusUrl(merged.url, { allowLoopbackHttp: true });
    if (!url) continue;
    const pageUrl = safeStatusUrl(merged.pageUrl) ?? safeStatusUrl(merged.url) ?? '';
    const format = merged.format === 'gcp-incidents' ? 'gcp-incidents' : 'statuspage';
    const label = typeof merged.label === 'string' && merged.label ? merged.label : labelOf(tool);
    out.push({ tool, label, url, pageUrl, format, servicePattern: merged.servicePattern ?? null });
  }
  return out;
}

const unknownEntry = (source, checkedAt) => ({
  tool: source.tool,
  label: source.label,
  level: 'unknown',
  text: LEVEL_TEXT.unknown,
  description: '',
  pageUrl: source.pageUrl,
  checkedAt,
});

function readCacheFile(file) {
  if (!file) return {};
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return isObject(data?.sources) ? data.sources : {};
  } catch { return {}; }
}

function writeCacheFile(file, entries) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ schema: 1, sources: entries }, null, 2) + '\n', 'utf8');
    fs.renameSync(temp, file);
  } catch { /* 缓存写失败不影响界面和额度刷新 */ }
}

/**
 * 轻量状态监测器。snapshot() 只读内存/缓存绝不阻塞；refresh() 并发短超时拉取，失败静默降级为 unknown。
 */
export function createProviderStatusMonitor({ config = {}, fetchImpl = fetch, clock = Date.now, cacheFile = null, onChange = () => {} } = {}) {
  const ttlMs = (Number.isInteger(config?.ttlSeconds) && config.ttlSeconds > 0 ? config.ttlSeconds * 1000 : DEFAULT_TTL_MS);
  const timeoutMs = (Number.isInteger(config?.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS);
  const cache = { ...readCacheFile(cacheFile) };
  let inFlight = null;

  const isFresh = (entry, now) => {
    if (!isObject(entry) || typeof entry.checkedAt !== 'number') return false;
    const maxAge = entry.level === 'unknown' ? Math.min(ttlMs, FAILURE_RETRY_MS) : ttlMs;
    return now - entry.checkedAt < maxAge;
  };

  const fetchOne = async (source) => {
    const checkedAt = clock();
    try {
      const response = await fetchImpl(source.url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response?.ok) return unknownEntry(source, checkedAt);
      const data = await response.json();
      const parsed = parseProviderPayload(source.format, data, source);
      return {
        tool: source.tool,
        label: source.label,
        level: parsed.level,
        text: parsed.text,
        description: parsed.description,
        pageUrl: source.pageUrl,
        checkedAt,
      };
    } catch {
      return unknownEntry(source, checkedAt);
    }
  };

  return {
    snapshot(tools = []) {
      return resolveStatusSources(tools, config).map((source) => {
        const hit = cache[source.url];
        if (isObject(hit) && Object.hasOwn(LEVEL_TEXT, hit.level)) {
          return {
            tool: source.tool,
            label: source.label,
            level: hit.level,
            text: LEVEL_TEXT[hit.level],
            description: typeof hit.description === 'string' ? hit.description : '',
            pageUrl: source.pageUrl,
            checkedAt: typeof hit.checkedAt === 'number' ? hit.checkedAt : null,
          };
        }
        return unknownEntry(source, null);
      });
    },

    refresh(tools = []) {
      if (inFlight) return inFlight;
      const now = clock();
      const sources = resolveStatusSources(tools, config);
      const unique = [];
      const seen = new Set();
      for (const source of sources) {
        if (seen.has(source.url)) continue;
        seen.add(source.url);
        if (!isFresh(cache[source.url], now)) unique.push(source);
      }
      if (!unique.length) return Promise.resolve(this.snapshot(tools));
      inFlight = Promise.allSettled(unique.map(async (source) => {
        const next = await fetchOne(source);
        const before = cache[source.url];
        cache[source.url] = next;
        return !before || before.level !== next.level || before.description !== next.description;
      })).then((results) => {
        writeCacheFile(cacheFile, cache);
        if (results.some((r) => r.status === 'fulfilled' && r.value)) onChange();
        return this.snapshot(tools);
      }).finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
}
