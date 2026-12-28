// 同一家有两个及以上可自动用的账号时，先要用户同意才自动挑号、换号。没同意就只用名单里排第一的那个，
// 其余的按「点名才用」算，人点名照样能用。同意按客户端记在 switches.json 的 multiAccount，值是同意的时间。
import path from 'node:path';
import { INSTALL } from './channel.mjs';
import { readSwitches, writeSwitches } from './switch-file.mjs';

export const RISK = '本工具非各厂商官方产品，只用于你本人的账号。多账号轮换、超限换号和无人值守运行可能违反服务条款，导致限流或封号。开启前请自行阅读所用服务的现行条款。';

const clientOf = (account) => account.client ?? account.tool; // 额度那边的账号行用 tool
const canAuto = (account) => account.dispatch !== 'off' && (account.schedule
  ? [account.schedule.otherwise, ...(account.schedule.rules ?? []).map((r) => r.mode)].includes('auto') : account.dispatch === 'auto');

export const agreedAt = (client, data) => { const at = readSwitches(data).multiAccount?.[client]; return typeof at === 'string' && at ? at : null; };

/** 没同意的客户端 → { first: 只用哪个账号, rest: 不自动用的账号 }。都同意了或每家只有一个就是空的。 */
export function heldClients(accounts, data) {
  const groups = Map.groupBy(accounts.filter(canAuto), clientOf);
  const many = [...groups].filter(([, list]) => list.length > 1);
  if (!many.length) return new Map();
  const agreed = readSwitches(data).multiAccount ?? {};
  return new Map(many.filter(([client]) => !(typeof agreed[client] === 'string' && agreed[client])).map(([client, list]) => {
    // 固定「自动」的排在只有某些时间自动的前面，和没点名时用的默认账号是同一个
    const first = list.find((a) => a.dispatch === 'auto') ?? list[0];
    return [client, { first: first.id, rest: list.filter((a) => a !== first).map((a) => a.id) }];
  }));
}
/** 没同意、因此不能自动用的账号编号。 */
export const heldAccounts = (accounts, data) => new Set([...heldClients(accounts, data).values()].flatMap((g) => g.rest));

export function agree(client, data, now = Date.now()) {
  writeSwitches((all) => ({ ...all, multiAccount: { ...all.multiAccount, [client]: new Date(now).toISOString() } }), data);
}
export function revoke(client, data) {
  writeSwitches((all) => { const { [client]: _, ...rest } = all.multiAccount ?? {}; return { ...all, multiAccount: rest }; }, data);
}

const setup = () => path.join(INSTALL, 'bin', 'herdr-setup.mjs');
export const agreeCommand = (client) => `node "${setup()}" agree ${client}`;
export const heldNotice = (client, first) => `同一家有多个自动账号，还没同意自动挑号和换号：现在只自动用 ${first}，这个号点名才用。看说明并同意：${agreeCommand(client)}`;
