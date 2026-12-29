import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadWorkbench } from './pages.mjs';

// Exercise the installed view functions with no WebView, account collection or network.
function view() {
  const elements = {};
  const context = {
    URLSearchParams, window: {addEventListener() {}},
    document: {addEventListener() {}, getElementById(id) {
      return elements[id] ??= {addEventListener() {}, classList: {add() {}, remove() {}}};
    }}
  };
  loadWorkbench(context, elements);
  return {context, elements};
}

test('active child with a previous question stays active in the list', () => {
  const {context: c} = view();
  const items = [
    {id:'m', role:'main', status:'空闲'},
    {id:'a', role:'child', parent:'m', activity:'运行中', pending:'待答复', reportedAt:1000},
    {id:'b', role:'child', parent:'m', activity:'空闲', pending:'待关窗', status:'待关窗'}
  ];
  c.normalizeMapPayload({items});
  const [main, child, idle] = c.state.map.items;
  assert.equal(idle.status, '空闲');
  const folded = c.renderWindow(main, [child, idle], '');
  assert.match(folded, /1 个运行中[\s\S]*2 个待处理/);
  assert.doesNotMatch(folded, /children-branch/);
  c.state.map.expanded.add('m');
  for (const html of [c.renderWindow(main, [child, idle], ''), c.renderChild(child, '')]) {
    assert.match(html, /status-pill running/);
    assert.match(html, /回报 · .*待答复/);
    assert.doesNotMatch(html, /status-pill attention/);
  }
  assert.ok(c.mapMatchesSearch(child, '待答复'));
  c.normalizeMapPayload({items:[{id:'old',status:'待关窗'}]});
  assert.equal(c.state.map.items[0].status, '待核实');
  assert.equal(c.state.map.items[0].pending, '待关窗');
});

test('a slow old request or fallback cannot replace newer live status', async () => {
  const {context:c} = view();
  let resolve;
  c.fetch = () => new Promise(done => {resolve = done;});
  const old = c.fetchWindowMap(false);
  const response = (source, at) => ({ok:true,json:async()=>({ok:true,source,payload:{at,items:[]}})});
  c.fetch = async url => {assert.equal(url, '/api/window-map?live=1');return response('live',200);};
  await c.fetchWindowMap(false);
  resolve(response('live', 50));
  await old;
  assert.equal(c.state.map.raw.at, 200);
  c.fetch = async () => response('cache',100);
  await c.fetchWindowMap(false);
  assert.equal(c.state.map.raw.at, 200);
  assert.equal(c.state.map.loadError, 'cache');
});

test('a standalone Codex window reflects each verified native activity transition', () => {
  const {context:c}=view();
  for(const [activity,css] of [['运行中','running'],['等输入','attention'],['空闲','idle'],['待核实','danger']]){
    c.normalizeMapPayload({items:[{id:'w4:pHR',client:'codex',role:'standalone',status:activity,activity}]});
    const item=c.state.map.items[0];
    assert.equal(item.status,activity);
    assert.match(c.renderWindow(item,[],''),new RegExp('status-pill '+css));
  }
});

test('a window that stopped on a question keeps the orange attention badge without a third-line summary', () => {
  const {context: c} = view();
  const last = {said: '改好了', ask: '<b>按这四条改，行吗？', at: 1000};
  const show = (x) => { c.normalizeMapPayload({items: [{id: 'w', role: 'standalone', status: '空闲', session: 's', last, ...x}]}); return c.renderWindow(c.state.map.items[0], [], ''); };
  assert.match(show({}), /status-pill attention[\s\S]*等你回话/);
  assert.doesNotMatch(show({}), /node-said|问你：|按这四条改/);
  assert.match(show({status: '运行中'}), /运行中/);
  assert.doesNotMatch(show({status: '运行中'}), /等你回话|node-said|改好了/);
  assert.doesNotMatch(show({role: 'child'}), /等你回话|node-said/);
  assert.doesNotMatch(show({last: null}), /node-said|等你回话/);
  c.normalizeMapPayload({items: [{id: 'w', status: '空闲'}]}); // the cached file has no words: the last live ones stay
  assert.equal(c.state.map.items[0].last, null);
});

test('fetchWindowMap captures collab tells and pending from the response', async () => {
  const {context: c} = view();
  const collab = { tells: [{ at: 200, id: 't1', summary: '同步进度', state: 'sent' }], pending: [{ at: 300, id: 'p1', summary: '待投消息', state: 'queued' }] };
  c.fetch = async () => ({ ok: true, json: async () => ({ ok: true, source: 'live', payload: { at: 500, items: [] }, collab }) });
  await c.fetchWindowMap(false);
  assert.deepEqual(JSON.parse(JSON.stringify(c.state.map.collab)), collab);
});
