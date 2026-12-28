import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cliDefinition, simplify } from '../contract/collect.mjs';
import { BASELINE, differences } from '../contract/compare.mjs';

test('参数定义只留影响调用的部分，改说明文字不算差异', () => {
  const schema = (description, extra = {}) => ({ type: 'object', additionalProperties: false, required: ['b', 'a'],
    properties: { b: { type: 'array', description, items: { type: 'string', description } }, a: { type: 'string', enum: ['x'], ...extra } } });
  assert.deepEqual(differences(simplify(schema('旧')), simplify(schema('新'))), []);
  assert.deepEqual(simplify(schema('旧')).required, ['a', 'b']);
  const found = differences(simplify(schema('旧')), simplify(schema('旧', { enum: ['x', 'y'], maxLength: 3 })));
  assert.equal(found.length, 2);
  assert.match(found.join('\n'), /properties › a › enum › 1/);
});

test('命令名和必填项按集合比：插一个只报一处，换次序不算', () => {
  const cli = (...commands) => ({ cli: { commands }, tools: { dispatch: { required: commands } } });
  assert.deepEqual(differences(cli('a', 'c'), cli('c', 'a')), []);
  assert.deepEqual(differences(cli('a', 'c'), cli('a', 'b', 'c')), ['cli › commands：多了 "b"', 'tools › dispatch › required：多了 "b"']);
  assert.deepEqual(differences(cli('a', 'c'), cli('a')), ['cli › commands：少了 "c"', 'tools › dispatch › required：少了 "c"']);
});

test('命令行定义从源码读出，命令本身不执行', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'cli.mjs'), mark = path.join(dir, 'ran');
  fs.writeFileSync(file, [
    "import { writeFileSync } from 'node:fs';",
    "import { parseArgs } from 'node:util';",
    "const { values } = parseArgs({ options: { why: { type: 'string' }, all: { type: 'boolean' } } });",
    `writeFileSync(${JSON.stringify(mark)}, 'x');`,
    'const commands = {',
    '  async start() {',
    '    if (values.all) return;',
    '  },',
    "  'auto-restart': async () => {},",
    '  list: async () => {},',
    '};',
    '',
  ].join('\n'));
  assert.deepEqual(cliDefinition(file), { commands: ['auto-restart', 'list', 'start'], options: { all: { type: 'boolean' }, why: { type: 'string' } } });
  assert.equal(fs.existsSync(mark), false);
});

test('基准里三个入口、命令行和编号规则都在', () => {
  const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  assert.deepEqual(Object.keys(baseline.tools), ['agent_control', 'agent_tasks', 'herdr_dispatch']);
  assert.ok(baseline.tools.agent_tasks.dispatch.required.includes('client'));
  assert.ok(baseline.cli.commands.includes('dispatch'));
  assert.equal(baseline.ids.routing['0123abcd'], 'background');
  assert.equal(baseline.ids.routing['w1:p2'], '拒绝');
});
