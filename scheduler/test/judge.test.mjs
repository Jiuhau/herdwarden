import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { judge } from '../lib/judge.mjs';

test('正常完成的汇报提到额度耗尽仍记做完', () => {
  const base = { client: 'codex', event: 'completed' };
  for (const text of [
    '已修复 Kimi 月度额度耗尽后无法选择候补账号的正式脚本缺陷。测试全部通过。',
    '已修复 quota_exceeded 和 HTTP 429 的处理。',
    "You've hit your weekly limit · resets 7pm\n以上是修复前的提示，测试已通过。",
    'You have exhausted your quota. Quota will reset at 7pm. Fixed the error handling.',
  ]) assert.equal(judge({ ...base, text }).reason, 'done', text);
});

test('独立客户端额度提示即使正常结束也记没额度', () => {
  for (const [client, text] of [
    ['claude', "You've hit your weekly limit · resets 7pm"],
    ['codex', 'You have exhausted your quota. Quota will reset at 7pm.'],
    ['agy', '⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded.'],
    ['agy', '⚠ TOO_MANY_REQUESTS (code 429): Try again later.'],
    ['kimi', '额度已用完'],
    ['codex', 'API Error: HTTP 429'],
  ]) assert.equal(judge({ client, event: 'completed', text }).reason, 'quota', text);
});

test('额度错误以执行层诊断为准，普通失败汇报不误判', () => {
  for (const event of ['completed', 'failed']) {
    assert.equal(judge({ client: 'codex', event, error: 'usage_limit_reached', text: '部分工作已完成。' }).reason, 'quota');
  }
  assert.equal(judge({ client: 'codex', event: 'failed', error: 'ECONNRESET', text: '已排查额度耗尽的问题。' }).reason, 'crashed');
});

test('Codex 自报未执行的历史两轮都不算成功，也不自动续跑', () => {
  const base = { client: 'codex', event: 'completed', tools: [] };
  for (const text of [
    '这次任务尚未完成，审稿文件、脚本修改和测试结果均未产出。',
    '当前会话无法调用本机命令、文件读写工具，因此卡在第一步。没有实际命令执行，也就没有报错原文。\n\n本轮未生成任何结果。',
    '未能完成。\n【未完成】：当前会话工具缺失\n\n====== el psy congroo ======',
  ]) {
    const r = judge({ ...base, text });
    assert.equal(r.reason, 'failed', text);
    assert.equal(r.noRetry, true);
    assert.match(r.detail, /未执行任何工具调用/);
    assert.match(r.detail, /未经调用回执证实/);
    assert.equal(r.refusal, undefined);
  }
});

test('未完成的报告按实际工具回执区分，旧轮工具不可充数', () => {
  const base = { client: 'codex', event: 'completed', text: '【未完成】：不能继续操作' };
  for (const [tools, permissionDenied, detail] of [
    [null, false, /记录无法核对/],
    [[{ status: 'failed', error: { message: 'Unknown tool' } }], false, /工具缺失或不可用回执/],
    [[{ status: 'failed', error: { message: 'Permission denied' } }], false, /权限拒绝回执/],
    [[], true, /权限拒绝回执/],
    [[{ status: 'failed', error: { message: 'exit code 1' } }], false, /工具失败或取消回执/],
    [[{ status: 'completed' }], false, /1 次工具调用，1 次完成/],
  ]) {
    const r = judge({ ...base, tools, permissionDenied });
    assert.equal(r.reason, 'failed');
    assert.equal(r.noRetry, true);
    assert.match(r.detail, detail);
  }
});

test('纯文字答复、正常完成和既有拒绝判定保持兼容', () => {
  const base = { client: 'codex', event: 'completed', tools: [] };
  for (const text of [
    '这是 PowerShell 中读取文件的方法。',
    '工具不可用时可以联系管理员。',
    '当前会话无法调用本机工具。没有实际命令执行。',
    '已完成修复。此前曾出现工具不可用，现已恢复。',
    '示例：这次任务尚未完成。',
    '以下是标记的示例：\n~~~\n【未完成】：示例原因\n~~~',
  ]) assert.equal(judge({ ...base, text }).reason, 'done', text);
  assert.equal(judge({ ...base, text: '已完成修复', tools: [{ status: 'failed' }, { status: 'completed' }] }).reason, 'done');
  assert.equal(judge({ ...base, text: '【拒绝】整项：安全限制' }).reason, 'refused');
  assert.equal(judge({ ...base, client: 'claude', text: '这次任务尚未完成。' }).reason, 'done');
});
