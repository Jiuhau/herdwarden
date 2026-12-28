import { sources } from './sources/index.mjs';

export function mergeQuotaAccounts(tuning, registry, directory) {
  const byId = new Map(tuning.map(item => [item.id, item]));
  return registry.accounts.flatMap(item => {
    const source = sources[item?.client];
    if (!source || typeof item.home !== 'string') return [];
    const extra = byId.get(item.id) ?? {};
    return [{
      ...extra,
      id: item.id, tool: item.client, label: item.label, route: item.route, home: item.home,
      dispatch: item.dispatch, schedule: item.schedule, confirmRule: item.confirmRule, quotaSource: item.quotaSource,
      launcher: extra.launcher ?? source.launcher ?? item.launcher,
      // Other clients' entry arguments belong to their launcher script.
      args: source.usesEntryArgs ? item.args ?? [] : [],
      env: item.env ?? {},
      quota: { ...source.quotaDefaults(item, directory), ...extra.quota }
    }];
  });
}
