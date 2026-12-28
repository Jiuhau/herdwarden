// 读屏幕用的几样东西，各家的 *-screen.mjs 共用。这里不认是哪一家。

// 一行拆成字符和各自的样式。正文里引用提示时字一样、样式不一样，靠它分开。
function parse(line, state) {
  const chars = [], styles = [];
  for (const [part, sgr] of line.matchAll(/\x1b\[([\d;:]*)m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[\d;?]*[A-Za-z]|[^\x1b]/gu)) {
    if (sgr !== undefined) {
      const codes = sgr.split(/[;:]/).map(Number);
      for (let i = 0; i < codes.length; i++) {
        const code = codes[i];
        if (code === 0) Object.assign(state, {dim: false, fg: ''});
        else if (code === 2) state.dim = true;
        else if (code === 22) state.dim = false;
        else if (code === 38 || code === 48) {
          const size = codes[i + 1] === 2 ? 5 : 3;
          if (code === 38) state.fg = codes.slice(i, i + size).join(';');
          i += size - 1;
        } else if (code === 39) state.fg = '';
        else if (code >= 30 && code <= 37 || code >= 90 && code <= 97) state.fg = String(code);
      }
    } else if (!part.startsWith('\x1b')) { chars.push(part); styles.push({...state}); }
  }
  const text = chars.join('').trimEnd();
  // 第 n 个非空字符的样式
  const at = n => styles[chars.map((c, i) => c.trim() ? i : -1).filter(i => i >= 0).at(n)] || {};
  return {text, at, width: width(chars.join(''))};
}
/** 带样式的屏幕拆成行：{ text, at(第几个非空字符) → { dim, fg }, width }。 */
export const styledLines = screen => {
  const state = {dim: false, fg: ''};
  return screen.trimEnd().split(/\r?\n/).map(line => parse(line, state));
};

// 忙时只认输入框下方已知的状态栏，弹窗和多出来的内容都不放行。
export const contextRow = /^\s*context:\s*(\d+(?:\.\d+)?)%(?:\s*\(\s*\d+(?:\.\d+)?[km]?\s*\/\s*(\d+(?:\.\d+)?)([km]?)\s*\))?\s*$/i;
export const statusOnly = rows => rows.length <= 2 && rows.every(line => !COVER.test(line) &&
  !/enter to (?:confirm|select)|esc to cancel|(?:^|\s)(?:❯|›|[1-9]\.)\s/i.test(line) &&
  (!line.trim() || contextRow.test(line) || / · |^\s*(?:Gemini\b|权限|Press \S.{0,24} to edit queued messages\b)/.test(line)));

const wide = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u;
export const width = text => [...text].reduce((sum, c) => sum + (wide.test(c) ? 2 : 1), 0);

// 盖住输入框的画面：登录、详细记录、设置和选择页。出现在「输入框」下面，说明上面那个只是正文里引用的样子。
// 只列整句提示，单个词（比如「login」）可能是状态栏里的窗口名。
export const COVER = /▔{3}|paste code here|select login method|browser didn.t open|detailed transcript|t r a n s c r i p t|\besc to (?:go back|close|return|exit)\b|\bctrl\+o to toggle\b|[↑←]\/[↓→] to (?:scroll|switch|navigate|adjust)|\bpress (?:enter|any key) to (?:continue|retry)\b/i;
