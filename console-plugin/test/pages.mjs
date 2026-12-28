// 测试共用：不开浏览器，把页面脚本放进一个假的中控台里跑。host 只给约定里公开的能力，用了别的会当场报错。
import fs from 'node:fs';
import { runInNewContext } from 'node:vm';

export const readUi = (name) => fs.readFileSync(new URL('../ui/' + name, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
export const esc = (s) => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

function highlight(text, query) {
  const raw = String(text ?? ''), q = (query || '').trim();
  const at = q ? raw.toLowerCase().indexOf(q.toLowerCase()) : -1;
  return at < 0 ? esc(raw) : `${esc(raw.slice(0, at))}<mark class="hl">${esc(raw.slice(at, at + q.length))}</mark>${esc(raw.slice(at + q.length))}`;
}

/** 假的中控台。seen 记下插件对它做过什么；seen.page 是现在显示的页，seen.subscriptions、seen.loaded 是核对插件各家的返回值。 */
export function fakeHost(over = {}, seen = {}) {
  Object.assign(seen, { page: 'map', topbar: {}, dialogs: [], asks: [], performed: [], accounts: [], subscriptions: [], loaded: [], waiting: false, ...seen });
  const kinds = {}, mine = ['status', 'map', 'dispatch'];
  const scroller = { scrollTop: 0 };
  const isActive = (page) => mine.includes(seen.page) && (!page || page === seen.page);
  const host = {
    esc, highlightText: highlight, formatClock: String, formatFullTime: String, formatDuration: String, formatAge: String,
    showToast() {}, copyText: async () => {}, renderAgentIcon: () => '',
    apiGet: async () => ({}), apiPost: async () => ({}), data: { get: async () => ({}), post: async () => ({}) },
    view: () => ({ addEventListener() {}, innerHTML: '' }),
    page: () => seen.page, isActive, scroller: () => scroller, switchPage(page) { seen.page = page; },
    // 和真的一样：只要显示的是本插件的页就收下，不分是哪一页
    topbar: { set: (spec) => isActive() && (Object.assign(seen.topbar, spec), true) },
    renderSidebar() {}, renderTopbar() {}, accounts: () => seen.accounts,
    dialog(title, html, submit) {
      const dialog = { title, html, submit, closed: false, content: { querySelector: () => null, querySelectorAll: () => [] }, isOpen: () => !dialog.closed, error() {}, close() { dialog.closed = true; } };
      seen.dialogs.push(dialog);
      return dialog;
    },
    canAddAgent: () => true, addAgent: { open() {}, ask: (ask) => { seen.asks.push(ask); } }, canOpenTask: () => true, openTask() {},
    extensions: { all: (name) => ({ subscriptions: seen.subscriptions, subscriptionsLoaded: seen.loaded })[name] ?? [], waiting: () => seen.waiting, join: () => '', some: () => false },
    todo: {
      kind: (name, spec) => { kinds[name] = spec; }, onClick() {}, load() {}, render() {}, perform: (button, item, done) => { seen.performed.push({ item, done }); },
      button: (action, item, label, extra) => `<button class="${extra || ''}" data-todo="${action}" data-id="${esc(item.id)}">${label}</button>`,
    },
    notice: (text, extra, bad) => `<div class="alert-box visible${bad ? '' : ' warn'}"><span>${esc(text)}</span>${extra || ''}</div>`,
    paint(el, html) { if (el && el.__html !== html) { el.innerHTML = html; el.__html = html; } }, paintList() {},
    ...over,
  };
  seen.kinds = kinds;
  seen.card = (item) => `${kinds[item.kind].label(item)}<h2>${esc(item.title)}</h2>${kinds[item.kind].body(item)}`;
  return host;
}

// 只给测试：把工作台内部的函数交出来，要真页面的几样换成空的。
const EXPOSE = `
  initMapShell = function () {};
  const origRenderMapAll = renderMapAll;
  renderSidebar = updateMapPill = renderMapAll = function () {};
  Object.assign(globalThis, { state, work, detail, normalizeMapPayload, renderMapTree, computeMapVisible, accountEntries,
    renderAccountPills, renderWindow, renderChild, mapMatchesSearch, fetchWindowMap, selectTask, origRenderMapAll, renderPane,
    computeCrossWindowWaits, windowCollabFor, projectCollabFor, plugin });
`;

/** 工作台和额度两页放进 context；elements 里是假的页面元素，没有的现造。返回 fakeHost 的 seen。 */
export function loadWorkbench(context, elements, hostOver = {}) {
  const seen = {};
  const host = fakeHost({
    view: (id) => context.document.getElementById('view-' + id),
    apiGet: async (path) => (await context.fetch(path)).json(),
    ...hostOver,
  }, seen);
  context.console = console;
  runInNewContext(readUi('quota.js'), context);
  runInNewContext(readUi('window-detail.js'), context);
  runInNewContext(readUi('work.js').replace('tierPicker: tierPicker, state: state', 'takeoverBox, renderCompose, tierPicker: tierPicker, state: state'), context);
  runInNewContext(readUi('workbench.js').replace('  return plugin;', EXPOSE + '  return plugin;'), context);
  context.window.HerdrPages.quota(host);
  context.window.HerdrPages.workbench(host).init();
  context.todo = { card: seen.card };
  return seen;
}
