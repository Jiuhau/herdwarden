import '../test/guarded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTellQueue } from './tell-queue.mjs';
import { historyFile, readTellActivity, recordTellSent, summarizeTell, TELL_HISTORY_MAX, TELL_SUMMARY_MAX } from './tell-history.mjs';

const win = (n, client = 'claude') => ({ paneId: 'w1:p' + n, sessionId: 'sess' + n, client });

test('summarizeTell 剥离窗口消息前缀、压成单行并截断到 140 字', () => {
  assert.equal(summarizeTell('【窗口消息·来自 甲窗】第一行\n  第二行\t第三行'), '第一行 第二行 第三行');
  const longText = '【窗口消息·来自 主窗】' + '测'.repeat(200);
  const summary = summarizeTell(longText);
  assert.equal(Array.from(summary).length, TELL_SUMMARY_MAX);
  assert.ok(!summary.includes('窗口消息·来自'));
});

test('recordTellSent 原子写入并最多保留 80 条，损坏行与写入失败都不抛错', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'tells');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(historyFile(dir), '{坏行\n');

  for (let i = 1; i <= 85; i++) {
    const saved = recordTellSent({
      at: 1000 + i,
      id: 'id-' + i,
      from: win(1),
      fromName: '甲窗',
      fromWorkspace: 'herdwarden',
      to: win(2, 'codex'),
      toName: '乙窗',
      toWorkspace: 'herdwarden',
      summary: '【窗口消息·来自 甲窗】消息 ' + i + ' ' + '长'.repeat(200),
      urgent: i % 2 === 0,
    }, { root: dir });
    assert.equal(saved.state, 'sent');
    assert.equal(Array.from(saved.summary).length, TELL_SUMMARY_MAX);
  }

  const { tells, pending } = readTellActivity({ root: dir });
  assert.equal(tells.length, TELL_HISTORY_MAX);
  assert.equal(tells[0].id, 'id-85');
  assert.equal(tells[0].at, 1085);
  assert.equal(tells[0].urgent, false);
  assert.equal(tells[1].id, 'id-84');
  assert.equal(tells[1].urgent, true);
  assert.equal(tells.at(-1).id, 'id-6');
  assert.deepEqual(pending, []);

  // limit 限制返回条数
  assert.equal(readTellActivity({ root: dir, limit: 5 }).tells.length, 5);

  // 目标目录被文件占住时静默失败，返回 null 不抛错
  const blocked = path.join(root, 'not-a-dir');
  fs.writeFileSync(blocked, 'x');
  assert.equal(recordTellSent({ from: win(1), to: win(2), summary: '测试' }, { root: blocked }), null);
  assert.deepEqual(readTellActivity({ root: blocked }), { tells: [], pending: [] });
});

test('readTellActivity 同时返回倒序历史与排队中待投递摘要，跳过回话和坏文件', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tell-activity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'tells');
  // 目录不存在时返回空数组
  assert.deepEqual(readTellActivity({ root: dir }), { tells: [], pending: [] });

  let clock = 5000;
  const queue = createTellQueue({ root: dir, now: () => ++clock });
  queue.add({
    to: win(2), toName: '乙窗', toWorkspace: 'proj-a',
    from: win(1), fromName: '甲窗', fromWorkspace: 'proj-a',
    text: '【窗口消息·来自 甲窗】先别动同一批文件\n等我合完',
    why: '对方输入框里有没发出去的字', urgent: true,
  });
  const toReply = queue.add({
    to: win(3), toName: '丙窗',
    from: win(1), fromName: '甲窗',
    text: '【窗口消息·来自 甲窗】超时的那条',
    why: '草稿',
  });
  queue.reply(toReply, '对方窗口已经关了', clock + 100);
  fs.writeFileSync(path.join(dir, '000099-abcdef123456.json'), '{坏文件');

  recordTellSent({
    at: 4000, from: win(2), fromName: '乙窗', fromWorkspace: 'proj-a',
    to: win(1), toName: '甲窗', toWorkspace: 'proj-a',
    summary: '【窗口消息·来自 乙窗】旧一条', urgent: false,
  }, { root: dir });
  recordTellSent({
    at: 6000, from: win(1), fromName: '甲窗', fromWorkspace: 'proj-a',
    to: win(2), toName: '乙窗', toWorkspace: 'proj-a',
    summary: '【窗口消息·来自 甲窗】新一条', urgent: true,
  }, { root: dir });

  const activity = readTellActivity({ root: dir });
  assert.deepEqual(activity.tells.map((x) => [x.at, x.summary, x.urgent, x.state]), [
    [6000, '新一条', true, 'sent'],
    [4000, '旧一条', false, 'sent'],
  ]);
  assert.equal(activity.pending.length, 1);
  assert.deepEqual(activity.pending[0], {
    at: 5001,
    id: activity.pending[0].id,
    from: win(1),
    fromName: '甲窗',
    fromWorkspace: 'proj-a',
    to: win(2),
    toName: '乙窗',
    toWorkspace: 'proj-a',
    summary: '先别动同一批文件 等我合完',
    why: '对方输入框里有没发出去的字',
    urgent: true,
    state: 'queued',
  });
});
