'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Export only the model selection fields. Providers can also contain credentials.
const catalog = `
import json, sys, tomllib
from pathlib import Path
cfg = tomllib.loads(Path(sys.argv[1]).read_text(encoding='utf-8-sig'))
rows = []
for alias, entry in cfg.get('models', {}).items():
    model = {**entry, **entry.get('overrides', {})}
    provider = cfg.get('providers', {}).get(model.get('provider'), {})
    levels = model.get('support_efforts', [])
    # Only the kimi provider honors the per-process override.
    selectable = provider.get('type') == 'kimi' and isinstance(levels, list)
    rows.append({
        'model': alias,
        'efforts': levels if selectable else [],
        'defaultModel': alias == cfg.get('default_model'),
        'defaultEffort': model.get('default_effort'),
        'preferredEffort': cfg.get('thinking', {}).get('effort')
    })
print(json.dumps(rows))
`;

function kimiModels(home, python = 'python') {
  const result = spawnSync(python, ['-I', '-B', '-c', catalog, path.join(home, 'config.toml')], {
    encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  if (result.status !== 0) throw Error('Kimi 模型配置不可读');
  return JSON.parse(result.stdout).filter(row => /^[a-z0-9][a-z0-9./_-]{0,119}$/i.test(row.model)).map(row => {
    const efforts = [...new Set(row.efforts.filter(level => typeof level === 'string' && /^[a-z][a-z0-9_-]{0,19}$/.test(level)))];
    return {
      model: row.model, efforts, defaultModel: row.defaultModel,
      defaultEffort: efforts.includes(row.defaultEffort) ? row.defaultEffort : null,
      preferredEffort: efforts.includes(row.preferredEffort) ? row.preferredEffort : null,
    };
  });
}

// Native Kimi accepts levels outside support_efforts. Validate against the
// selected account and model again at startup (including queued tasks).
function kimiEffortEnv(home, alias, effort, python) {
  if (!effort) return {};
  const row = kimiModels(home, python).find(m => alias ? m.model === alias : m.defaultModel);
  if (!row?.efforts.includes(effort)) throw Error('Kimi 所选模型未声明可指定此档位：' + effort);
  return { KIMI_MODEL_THINKING_EFFORT: effort };
}

// profile.bind describes the base preference. The resolved request (including
// the process override) is recorded in the native session's own log.
function kimiRequest(wire, since = 0) {
  if (!wire || !/[\\/]agents[\\/]main[\\/]wire\.jsonl$/i.test(wire)) return null;
  const log = path.resolve(path.dirname(wire), '../../logs/kimi-code.log');
  let fd;
  try {
    fd = fs.openSync(log, 'r');
    const size = fs.fstatSync(fd).size;
    const bytes = Buffer.alloc(Math.min(size, 256 * 1024));
    const n = fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    const lines = bytes.subarray(0, n).toString('utf8').split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; --i) {
      const match = /^(\S+) INFO\s+llm config\s+turnStep=\d+\.\d+ .*?\bmodelAlias=(\S+)\s+thinkingEffort=([a-z0-9_-]+)(?:\s|$)/i.exec(lines[i]);
      if (!match) continue;
      if (!(Date.parse(match[1]) >= since)) return null;
      return { model: match[2], effort: match[3] };
    }
  } catch { /* Older clients may have only the profile binding. */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return null;
}

module.exports = { kimiModels, kimiEffortEnv, kimiRequest };
