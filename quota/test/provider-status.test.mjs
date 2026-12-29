import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_TIMEOUT_MS,
  FAILURE_RETRY_MS,
  createProviderStatusMonitor,
  parseGcpIncidents,
  parseStatuspage,
  resolveStatusSources,
  safeProxyUrl,
  safeStatusUrl,
} from '../lib/provider-status.mjs';
import { resolveConfig } from '../../src/config.mjs';

test('parseStatuspage：绿/黄/红/未知解析正确', () => {
  assert.deepEqual(parseStatuspage({ status: { indicator: 'none', description: 'All Systems Operational' } }), {
    level: 'ok', text: '正常', description: 'All Systems Operational',
  });
  assert.equal(parseStatuspage({ status: { indicator: 'minor', description: 'Elevated errors' } }).level, 'degraded');
  assert.equal(parseStatuspage({ status: { indicator: 'maintenance', description: 'Scheduled' } }).level, 'degraded');
  assert.equal(parseStatuspage({ status: { indicator: 'major', description: 'Major outage' } }).level, 'outage');
  assert.equal(parseStatuspage({ status: { indicator: 'critical', description: 'Down' } }).level, 'outage');
  assert.equal(parseStatuspage({ status: { indicator: 'weird' } }).level, 'unknown');
  assert.equal(parseStatuspage(null).level, 'unknown');
});

test('parseGcpIncidents：过滤已结束和不相关产品，区分降级与中断', () => {
  assert.equal(parseGcpIncidents([], 'gemini').level, 'ok');
  assert.equal(parseGcpIncidents('bad', 'gemini').level, 'unknown');

  const closed = [{ service_name: 'Gemini API', end: '2026-12-01T00:00:00Z', severity: 'high' }];
  assert.equal(parseGcpIncidents(closed, 'gemini').level, 'ok');

  const unrelated = [{ service_name: 'Cloud Storage', end: null, severity: 'high', external_desc: 'Storage issue' }];
  assert.equal(parseGcpIncidents(unrelated, 'gemini|vertex').level, 'ok');

  const degraded = [{ service_name: 'Vertex AI', end: null, severity: 'medium', external_desc: 'Increased latency' }];
  assert.deepEqual(parseGcpIncidents(degraded, 'gemini|vertex'), {
    level: 'degraded', text: '部分降级', description: 'Increased latency',
  });

  const outage = [{ service_name: 'Gemini API', end: null, severity: 'high', status_impact: 'SERVICE_OUTAGE', external_desc: 'Outage' }];
  assert.equal(parseGcpIncidents(outage, 'gemini|vertex').level, 'outage');
});

test('safeStatusUrl 与 resolveStatusSources：安全校验、关闭与覆盖 URL', () => {
  assert.equal(safeStatusUrl('https://status.example.com/api.json'), 'https://status.example.com/api.json');
  assert.equal(safeStatusUrl('http://status.example.com/api.json'), null);
  assert.equal(safeStatusUrl('http://127.0.0.1:9999/api.json'), null);
  assert.equal(safeStatusUrl('http://127.0.0.1:9999/api.json', { allowLoopbackHttp: true }), 'http://127.0.0.1:9999/api.json');
  assert.equal(safeStatusUrl('javascript:alert(1)'), null);

  assert.deepEqual(resolveStatusSources(['custom'], { enabled: false }), []);
  const sources = resolveStatusSources(['custom-a', 'custom-b', 'custom-c'], {
    enabled: true,
    sources: {
      'custom-a': { url: 'http://127.0.0.1:1234/a.json', pageUrl: 'https://status.example.com/', label: 'MockA' },
      'custom-b': false,
      'custom-c': { url: 'javascript:alert(1)' },
    },
  });
  assert.equal(sources.length, 1);
  assert.equal(sources[0].label, 'MockA');
});

test('createProviderStatusMonitor：TTL 缓存、文件落盘、失败降级为未知且不误报宕机', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, 'provider-status.json');
  let now = 1_000_000;
  let calls = 0;
  let mode = 'ok';
  let changes = 0;

  const config = {
    enabled: true,
    ttlSeconds: 300,
    timeoutMs: 2000,
    sources: {
      mock: { url: 'https://mock.example.com/status.json', pageUrl: 'https://mock.example.com/', label: 'Mock', format: 'statuspage' },
    },
  };
  const fetchImpl = async () => {
    calls++;
    if (mode === 'ok') return { ok: true, json: async () => ({ status: { indicator: 'none', description: 'OK' } }) };
    if (mode === 'degraded') return { ok: true, json: async () => ({ status: { indicator: 'minor', description: 'Slow' } }) };
    if (mode === 'http500') return { ok: false, status: 500 };
    if (mode === 'badjson') return { ok: true, json: async () => { throw new SyntaxError('bad json'); } };
    throw new Error('network down');
  };

  const monitor = createProviderStatusMonitor({ config, fetchImpl, clock: () => now, cacheFile, onChange: () => { changes++; } });
  // 初始缓存为空：snapshot 立即返回 unknown，不阻塞
  assert.equal(monitor.snapshot(['mock'])[0].level, 'unknown');
  assert.equal(calls, 0);

  await monitor.refresh(['mock']);
  assert.equal(calls, 1);
  assert.equal(changes, 1);
  assert.equal(monitor.snapshot(['mock'])[0].level, 'ok');

  // TTL 内不重复拉取
  now += 60_000;
  await monitor.refresh(['mock']);
  assert.equal(calls, 1);

  // 新实例从缓存文件恢复状态
  const reloaded = createProviderStatusMonitor({ config, fetchImpl, clock: () => now, cacheFile });
  assert.equal(reloaded.snapshot(['mock'])[0].level, 'ok');

  // TTL 过期后拉取到降级
  now += 250_000;
  mode = 'degraded';
  await monitor.refresh(['mock']);
  assert.equal(calls, 2);
  assert.equal(changes, 2);
  assert.equal(monitor.snapshot(['mock'])[0].level, 'degraded');

  // 拉取失败静默降级为 unknown（绝不误报 outage），且按 FAILURE_RETRY_MS 退避
  for (const failure of ['http500', 'badjson', 'throw']) {
    now += 301_000;
    mode = failure;
    await monitor.refresh(['mock']);
    assert.equal(monitor.snapshot(['mock'])[0].level, 'unknown', failure);
    assert.equal(monitor.snapshot(['mock'])[0].text, '状态未知', failure);
  }
  const callsAfterFail = calls;
  now += FAILURE_RETRY_MS - 1;
  await monitor.refresh(['mock']);
  assert.equal(calls, callsAfterFail);
  now += 2;
  mode = 'ok';
  await monitor.refresh(['mock']);
  assert.equal(calls, callsAfterFail + 1);
  assert.equal(monitor.snapshot(['mock'])[0].level, 'ok');
});

test('createProviderStatusMonitor：通过本地 mock HTTP 实测 fetch 与超时降级', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/slow') return void setTimeout(() => { res.writeHead(200); res.end('{}'); }, 500);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: { indicator: 'major', description: 'API outage' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const monitor = createProviderStatusMonitor({
    config: {
      enabled: true,
      ttlSeconds: 60,
      timeoutMs: 120,
      sources: {
        fast: { url: `http://127.0.0.1:${port}/ok`, pageUrl: 'https://status.example.com/', label: 'Fast' },
        slow: { url: `http://127.0.0.1:${port}/slow`, pageUrl: 'https://status.example.com/', label: 'Slow' },
      },
    },
  });
  const result = await monitor.refresh(['fast', 'slow']);
  assert.equal(result.find((x) => x.tool === 'fast').level, 'outage');
  assert.equal(result.find((x) => x.tool === 'slow').level, 'unknown');
});

test('providerStatus proxy：校验代理地址、走代理读取且非法代理不回退直连', async (t) => {
  assert.ok(DEFAULT_TIMEOUT_MS >= 8000);
  assert.equal(safeProxyUrl(null), null);
  assert.equal(safeProxyUrl(''), null);
  assert.equal(safeProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890/');
  assert.equal(safeProxyUrl('socks5://127.0.0.1:1080'), false);
  assert.equal(safeProxyUrl('not-a-url'), false);

  assert.equal(resolveConfig({ providerStatus: { proxy: '' } }, os.tmpdir()).providerStatus.proxy, null);
  assert.equal(resolveConfig({ providerStatus: { proxy: 'http://127.0.0.1:8888' } }, os.tmpdir()).providerStatus.proxy, 'http://127.0.0.1:8888/');
  assert.throws(() => resolveConfig({ providerStatus: { proxy: 'ftp://127.0.0.1:21' } }, os.tmpdir()), /代理地址/);

  let proxyHits = 0;
  const proxyServer = http.createServer((req, res) => {
    proxyHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: { indicator: 'minor', description: 'Via proxy' } }));
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => proxyServer.close());
  const { port } = proxyServer.address();

  const monitor = createProviderStatusMonitor({
    config: {
      enabled: true,
      ttlSeconds: 60,
      timeoutMs: 2000,
      proxy: `http://127.0.0.1:${port}`,
      sources: {
        proxied: { url: 'http://127.0.0.1:9/status.json', pageUrl: 'https://status.example.com/', label: 'Proxied' },
      },
    },
  });
  const ok = await monitor.refresh(['proxied']);
  assert.equal(proxyHits, 1);
  assert.equal(ok[0].level, 'degraded');
  assert.equal(ok[0].description, 'Via proxy');

  // 非法代理直接降级为 unknown，绝不静默直连
  let fetchCalled = false;
  const badMonitor = createProviderStatusMonitor({
    config: {
      enabled: true,
      proxy: 'bad-proxy',
      sources: { mock: { url: 'https://mock.example.com/s.json', pageUrl: 'https://mock.example.com/', label: 'Mock' } },
    },
    fetchImpl: async () => { fetchCalled = true; return { ok: true, json: async () => ({ status: { indicator: 'none' } }) }; },
  });
  const bad = await badMonitor.refresh(['mock']);
  assert.equal(fetchCalled, false);
  assert.equal(bad[0].level, 'unknown');
});
