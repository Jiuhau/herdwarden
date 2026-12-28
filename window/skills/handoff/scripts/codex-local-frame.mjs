// 给某些 Codex 任务附加一段说明（派窗和自动交接都走这里）。说明和认定条件在 window.json 的 codexFrame，
// 没配就什么都不加。
import { SETTINGS } from '../../../lib/settings.mjs';

export function isReverseOrGameTask(category, cwd = '', text = '') {
  const rule = SETTINGS.codexFrame;
  return category === 'reverse' || Boolean(rule?.cwd?.test(String(cwd)) || rule?.text?.test(String(text)));
}

export function codexLocalFrame(category, cwd = '', text = '') {
  const prompt = SETTINGS.codexFrame?.prompt;
  return prompt && isReverseOrGameTask(category, cwd, text) ? prompt : '';
}
