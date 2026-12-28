// 交接换号和独立窗口的排法：先按配置里的分工排客户端，同家再按额度。
// 能不能派、同家怎么排在 src/selection.mjs，这里只管哪家在前。
import { loadConfig } from '../../src/config.mjs';
import { canAutoPick, judgeAccounts, quotaOf, rankAccounts } from '../../src/selection.mjs';

import { routingCategory } from './state.mjs';

const rulesFor = (category, routing = loadConfig().routing) => {
  const kind = routingCategory(category);
  return routing.filter(rule => !rule.categories || rule.categories.includes(kind));
};

/** judgeAccounts 的结果按分工排好：能自动派的在前，点名才用的、低额度的、不能派的依次往后；额度读不到的排在同一档的最后。 */
export function byRouting(options, category) {
  const clients = [...new Set([...rulesFor(category).map(rule => rule.client), ...options.map(o => o.client)])];
  const tier = o => !o.available ? 3 : o.hint.skip ? 2 : canAutoPick(o) ? 0 : 1;
  return rankAccounts(options).sort((a, b) => tier(a) - tier(b) || (a.quota.state !== 'ok') - (b.quota.state !== 'ok') ||
    clients.indexOf(a.client) - clients.indexOf(b.client));
}

/**
 * 交接换号的候选。book 是额度结果文件读出来的 { accounts, problem }，line(account) 给刚查到的线路问题，
 * limited(id) 是不是只有近期用完的记录、没有读数。
 * 只收读得到额度的号（十分钟内的上一次读数算，太旧的读数不算）：额度未知就不换过去，一个都没有时返回空，由交接保留旧窗。
 * 分工里没写到的客户端不参与；整个没配分工就按名单顺序都参与。
 */
export function pickAccounts(accounts, book, { category = 'general', now = Date.now(), line, limited = () => false } = {}) {
  const { routing, quotaRefresh } = loadConfig(), rules = rulesFor(category, routing);
  const options = judgeAccounts(accounts, { now, needLine: true, line, weeklyPerHour: quotaRefresh.weeklyPerHour, quota: id => quotaOf(book.accounts?.[id], { now, staleMs: quotaRefresh.staleMinutes * 60_000, problem: book.problem }) });
  return byRouting(options.filter(o => canAutoPick(o) && o.quota.state === 'ok' && !limited(o.account) && (!routing.length || rules.some(rule => rule.client === o.client))), category)
    .map(o => ({ id: o.account, reason: rules.find(rule => rule.client === o.client)?.reason ?? '按账号名单顺序',
      ...(o.hint.caution ? { caution: o.hint.caution } : {}) }));
}
