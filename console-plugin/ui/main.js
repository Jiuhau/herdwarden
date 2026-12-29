// Herdwarden插件的页面入口：把三页的脚本拼成一个插件。
// quota.js、work.js 等按 /api/... 的写法要数据，归管家管的那些在这里转到本插件的接口。
'use strict';

if (window.Console) window.Console.register('herdwarden', function (host) {
  const ID = 'herdwarden';
  const DATA = '/api/plugins/' + ID + '/data/';
  const POLL_MS = 1000;
  // 页面脚本里归管家管的接口；别的（复制、状态等）照旧走中控台
  const OURS = /^\/api\/(refresh|order|open-verification|tasks(\/|\?|$)|window-map|window-talk|focus-window|dispatch|cron$|wakeup$|board(\/|\?|$)|access\/(dispatch|restore-schedule)|notices\/)/;

  let quota = { agents: [], pending: false, statusText: '正在读取状态…' };
  const seen = { epoch: null, quota: null, tasks: null };

  const get = function (path) { return OURS.test(path) ? host.data.get(path.slice(5)) : host.apiGet(path); };
  const post = function (path, body) { return OURS.test(path) ? host.data.post(path.slice(5), body) : host.apiPost(path, body); };

  const inner = Object.assign({}, host, {
    apiGet: get,
    apiPost: post,
    todo: Object.assign({}, host.todo, {
      kind: function (name, spec) {
        const wrapped = Object.assign({}, spec);
        if (spec.request) {
          wrapped.request = function () {
            const request = spec.request.apply(spec, arguments);
            if (request && OURS.test(request.path)) request.path = DATA + request.path.slice(5);
            return request;
          };
        }
        host.todo.kind(name, wrapped);
      }
    })
  });

  const parts = ['quota', 'workbench', 'dispatch'].map(function (name) { return window.HerdrPages[name](inner); });
  const quotaPage = parts[0];
  const workbench = parts[1];
  const dispatch = parts[2];

  function each(hook, arg) {
    parts.forEach(function (part) { if (part[hook]) part[hook](arg); });
  }

  function paintQuota() {
    quotaPage.onState(quota);
    host.renderSidebar();
    quotaPage.afterState();
    workbench.afterState();
  }

  let loadingQuota = false;
  let quotaAgain = false;
  async function loadQuota() {
    if (loadingQuota) {
      quotaAgain = true;
      return;
    }
    loadingQuota = true;
    try {
      const data = await host.data.get('state');
      if (data && data.ok) {
        quota = data;
        seen.quota = data.rev;
        seen.epoch = seen.epoch || data.epoch;
        paintQuota();
      }
    } catch (_) {
      // 接口停了的话，外壳会把这三页换成原因和启动按钮
    } finally {
      loadingQuota = false;
      if (quotaAgain) {
        quotaAgain = false;
        loadQuota();
      }
    }
  }

  async function poll() {
    let data;
    try {
      data = await host.data.get('changes' + (seen.tasks === null ? '' : '?since=' + seen.tasks));
    } catch (_) {
      return;
    }
    if (!data || !data.ok) return;
    if (seen.epoch !== null && seen.epoch !== data.epoch) {
      // 接口程序换过一个，序号从头来，全部重读
      seen.epoch = data.epoch;
      seen.tasks = data.tasks.rev;
      loadQuota();
      workbench.onReconnect();
      return;
    }
    seen.epoch = data.epoch;
    if (seen.quota !== data.quota) loadQuota();
    const first = seen.tasks === null;
    const moved = seen.tasks !== data.tasks.rev;
    seen.tasks = data.tasks.rev;
    if (moved && !first) workbench.onTasks({ all: data.tasks.all, tasks: data.tasks.tasks });
  }

  let timer = null;
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(async function () {
      if (!document.hidden) await poll();
      schedule();
    }, POLL_MS);
  }

  return {
    pages: Object.assign({}, quotaPage.pages, workbench.pages, dispatch.pages),
    api: workbench.api,
    init: function () { each('init'); },
    start: function () {
      each('start');
      loadQuota().then(function () { if (dispatch.prefetch) dispatch.prefetch(); });
      schedule();
      document.addEventListener('visibilitychange', function () { if (!document.hidden) poll(); });
    },
    // 账号总登记变了：重查一遍额度
    onAccounts: function () { post('/api/refresh', { fresh: false }).then(loadQuota, function () {}); },
    // 外壳的状态变了（换主题等）：额度重读一遍，倒计时跟着走
    onState: function () {
      if (seen.epoch !== null) loadQuota();
      quotaPage.onState(quota);
    },
    afterState: function () { each('afterState'); },
    onReconnect: function () { each('onReconnect'); loadQuota(); },
    onFocus: function () { each('onFocus'); }
  };
});
