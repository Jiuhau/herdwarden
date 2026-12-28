import { agentList } from '../../../src/agents/index.mjs';

// 每家的额度来源写在各自的适配器里（src/agents 的 quota），这里引进来。Each source exports:
//   quotaDefaults(registryAccount)  where its quota evidence lives under the account home
//   readQuota(context, account)     { source, observedAt, windows, groups?, login?, estimate? } or { reason }
//   readLogin(context, account)     { auth, authSource?, planType?, subscriptionName? }
export const sources = Object.fromEntries(await Promise.all(agentList.filter((a) => a.quota).map(async (a) => [a.id, await a.quota()])));
