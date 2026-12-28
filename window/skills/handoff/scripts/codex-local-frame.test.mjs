import '../../../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { codexLocalFrame, isReverseOrGameTask } from './codex-local-frame.mjs';

// 配置是测试副本里写的那份（window/test/sandbox.mjs 的 testSettings）
test('附加说明只在逆向类、配置的目录和关键词上出现', () => {
  assert.equal(isReverseOrGameTask('reverse', 'X:/projects/anything'), true);
  assert.equal(isReverseOrGameTask('dev', 'X:/projects/game-alpha'), true);
  assert.equal(isReverseOrGameTask('dev', 'X:/projects/game-platform', '排查内存修改后闪退'), true);
  assert.equal(isReverseOrGameTask('docs', 'X:/projects/web-shop', '整理发货文档'), false);
  assert.match(codexLocalFrame('reverse'), /本地工程与离线验证/);
  assert.equal(codexLocalFrame('dev', 'X:/projects/tools', '修复额度查询'), '');
});
