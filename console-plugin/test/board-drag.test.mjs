// 拖着的时候滚轮和贴边自动滚谁说了算：放在假的页面里，一帧一帧走。真页面里的见交接目录的走查脚本。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readUi } from './pages.mjs';

/** 可视区上下边是 100 和 700，按在 (50, startY) 上拖起来。 */
function page(startY = 400) {
  const on = {}, frames = [], scroller = { scrollTop: 1000, clientHeight: 600 }, dropped = [];
  const element = () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {}, remove() {}, querySelectorAll: () => [], cloneNode: element,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 40 }) });
  const window = { addEventListener(type, fn) { on[type] = fn; }, removeEventListener(type) { delete on[type]; } };
  const host = { ...element(), isConnected: true, getClientRects: () => [1], closest: () => null, setPointerCapture() {}, releasePointerCapture() {}, addEventListener(type, fn) { this[type] = fn; } };
  const context = { window, document: { createElement: element, body: element() }, requestAnimationFrame: (fn) => frames.push(fn), cancelAnimationFrame() { frames.length = 0; }, setTimeout: (fn) => fn() };
  runInNewContext(readUi('board-drag.js'), context);
  window.BoardDrag.attach(host, { scroller: () => scroller, view: () => ({ top: 100, bottom: 700 }), pick: () => ({ el: element() }), aim: () => ({ say: '' }), drop: () => dropped.push(1), hold() {}, onStart() {}, onEnd() {} });
  let now = 0;
  const event = (x) => ({ pointerId: 1, button: 0, clientX: 50, clientY: startY, target: window, preventDefault() {}, stopPropagation() {}, ...x });
  const api = { on, scroller, dropped, down: () => host.pointerdown(event()), move: (y) => on.pointermove(event({ clientX: 80, clientY: y })), wheel: (deltaY) => on.wheel(event({ deltaY, deltaMode: 0 })), event,
    frames: (n) => { for (let i = 0; i < n; i++) for (const fn of frames.splice(0)) fn(now += 16); } };
  return api;
}

test('贴着边滚滚轮：一格就是一格，自动滚让开；再往外推一段，自动滚才接着来', () => {
  for (const [y, sign, further] of [[690, 1, 710], [60, -1, 40]]) {
    const p = page();
    p.down();
    p.move(y);
    p.frames(10);
    const auto = p.scroller.scrollTop;
    assert.ok((auto - 1000) * sign > 0, '贴边先自动滚');
    p.wheel(-100 * sign);
    p.frames(60);
    assert.equal(p.scroller.scrollTop, auto - 100 * sign, '反着滚也不被拉回去');
    p.wheel(100 * sign);
    p.frames(60);
    assert.equal(p.scroller.scrollTop, auto, '顺着滚也不多走');
    p.move(further);
    p.frames(10);
    assert.ok((p.scroller.scrollTop - auto) * sign > 0);
  }
});

test('没按下的时候一个监听都不留在整页上；松手、按 Esc 以后也撤干净', () => {
  const p = page();
  assert.deepEqual(Object.keys(p.on), []);
  p.down();
  p.move(420);
  p.frames(200); // 拖住停几秒
  p.wheel(100);
  assert.equal(p.scroller.scrollTop, 1100);
  p.on.pointerup(p.event({ clientY: 420 }));
  assert.deepEqual([p.dropped.length, Object.keys(p.on)], [1, []]);
  p.down();
  p.move(420);
  p.frames(200);
  p.on.keydown({ ...p.event(), key: 'Escape' });
  p.wheel(100);
  assert.equal(p.scroller.scrollTop, 1100, '取消以后滚轮不归它管');
  p.on.pointerup(p.event());
  assert.deepEqual([p.dropped.length, Object.keys(p.on)], [1, []]);
});
