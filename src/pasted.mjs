// Claude Code（2.1.355 实测）把经终端粘贴进窗口的整段输入记成
//   \n\n<pasted_content id="ed65">\n原文\n</pasted_content id="ed65">\n
// 编号每次随机。只有整条输入恰好是这样一个完整标签才取里面的原文；标签外有别的字、首尾编号不一致、
// 多个标签、标签套标签、里面是空的，一律原样返回，照旧核验不过。
// 只用来核对程序自己投出去的首句和显示最后一句话。判断用户授权时读原样：粘贴的内容不算用户亲口说的。
const SHELL = /^[\r\n]*<pasted_content id="([0-9a-f]+)">\r?\n([\s\S]*?)\r?\n<\/pasted_content id="\1">[\r\n]*$/;

export function unwrapPasted(text) {
  const inner = SHELL.exec(text)?.[2];
  return inner?.trim() && !/<\/?pasted_content\b/.test(inner) ? inner : text;
}
