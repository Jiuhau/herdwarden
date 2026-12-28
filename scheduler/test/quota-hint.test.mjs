import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quotaHint, quotaLine } from '../mcp.mjs';

const H = 3_600_000, now = 1_800_000_000_000;
const q = (...ws) => ({ windows: ws.map(([label, r, h]) => ({ label, state: 'known', remainingPercent: r, resetsAt: now + h * H })) });

test('额度提示：快作废的先派，快用完的跳过', () => {
  assert.match(quotaLine(q(['5 小时', 93, 3], ['本周', 92, 96]), now), /5 小时剩 93%（3 小时后重置），本周剩 92%（4 天后重置）/);
  assert.match(quotaHint(q(['5 小时', 99, 3], ['本月', 6, 300]), now).skip, /本月额度只剩 6%/);
  assert.match(quotaHint(q(['本周', 45, 20]), now).use_first, /20 小时后重置/);
  assert.match(quotaHint(q(['5 小时', 50, 0.5], ['本周', 80, 100]), now).use_first, /30 分钟后重置/);
  assert.deepEqual(quotaHint(q(['本周', 25, 20], ['5 小时', 30, 0.5]), now), {});
  assert.deepEqual(Object.keys(quotaHint(q(['5 小时', 5, 1]), now)), ['caution']);
  assert.match(quotaHint(q(['5 小时', 5, 1]), now).caution, /余额低（剩 5%），快重置（1 小时后重置），可能中途用完/);
});
