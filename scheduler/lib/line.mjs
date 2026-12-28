// 要等就绪的专线：哪些账号走它、怎么查、启动器因它没就绪拦下时的原话，和「连续几次就绪才算稳」。
// 全由管家配置的 lines 按线路名登记，默认一条都没有。只读线路状态，不碰线路本身：没就绪就只能等。
export { vmReady } from '../../quota/lib/sources/claude-vm.mjs';

/** 登记了 wait 的线路，一条线路加一家客户端算一项。 */
export const waitLines = (lines) => Object.entries(lines).flatMap(([route, { clients = {} }]) => Object.entries(clients)
  .filter(([, item]) => item.wait).map(([client, { tunnel, wait }]) => ({ route, client, port: tunnel.port, ...wait })));
export const lineOf = (lines, client, route) => lines.find((line) => line.client === client && line.route === route) ?? null;
// 只认登记的那句拦截原话；防火墙被关等别的拦截不算
export const lineBlocked = (line, text) => new RegExp(line.blocked, 'm').test(String(text ?? ''));

export class Line {
  down = false; streak = 0;
  #okAt = -Infinity; #probing = null;
  constructor({ probe, need, name, now = Date.now }) { Object.assign(this, { probe, need, name, now }); }
  get stable() { return this.streak >= this.need; }
  // 刚查过是好的，不用再查
  fresh(ms) { return !this.down && this.now() - this.#okAt < ms; }
  block() { this.down = true; this.streak = 0; this.#okAt = -Infinity; }
  // 查一次，同时只有一个在查。没就绪立刻算断线；就绪一次不解除断线
  peek() {
    return this.#probing ??= Promise.resolve().then(this.probe).then((ok) => ok === true, () => false)
      .then((ok) => { if (ok) this.#okAt = this.now(); else this.block(); return ok; })
      .finally(() => { this.#probing = null; });
  }
  // 定时抽查用：连续够次数才算稳。断线时会在好和坏之间来回跳
  async sample() {
    if (await this.peek() && ++this.streak >= this.need) this.down = false;
  }
}
