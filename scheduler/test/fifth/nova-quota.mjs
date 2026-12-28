// 测试用第五家的额度来源：读账号目录里的一个文件。
import fs from 'node:fs';
import path from 'node:path';
import { quotaWindow } from '../windows.mjs';

export const heavy = false;
export const quotaDefaults = ({ home }) => ({ type: 'nova-usage', file: path.join(home, 'usage.json') });
export const loginFiles = () => [];
export const checkEntry = () => true;
export const readLogin = async () => ({ auth: 'in' });
export async function readQuota(context, account) {
  const { five, week, resets } = JSON.parse(fs.readFileSync(account.quota.file, 'utf8'));
  return { source: 'nova-usage', observedAt: Date.now(), windows: [quotaWindow('five_hour', five, resets), quotaWindow('week', week, resets)] };
}
