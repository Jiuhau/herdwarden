// 拖动的底子：用指针事件自己做，浏览器原生拖放在拖的时候滚不了页面。
// 只管抓起来、跟着走、滚页面、写落点、松手或取消；能拖什么、落在哪算什么，由用它的页面说。
'use strict';

window.BoardDrag = (function () {
  const START = 6; // 按下后移过这么多像素才算拖，不到就还是点击
  const ZONE = 64; // 离可视区上下边缘多近开始滚
  const FAST = 1100; // 贴着边时每秒滚多少像素

  /** 每秒滚多少像素：负的往上，正的往下，0 不滚。越贴边越快，出了边按最快算。 */
  function edgeSpeed(y, top, bottom) {
    const zone = Math.min(ZONE, (bottom - top) / 4);
    if (!(zone > 0)) return 0;
    const near = y < top + zone ? y - (top + zone) : y > bottom - zone ? y - (bottom - zone) : 0;
    const part = Math.max(-1, Math.min(1, near / zone));
    return part * Math.abs(part) * FAST;
  }

  /**
   * opt.scroller()        滚动的是哪一块
   * opt.view()            看得见图的上下边 { top, bottom }，吸在边上的那几条要除掉；靠近这两条边就滚
   * opt.pick(target)      按在这里能拖什么：{ el, ... }，不能拖给 null
   * opt.aim(held, x, y)   指针现在指着哪：{ box, say, still, ... }，不是能放的地方给 null。
   *                       box 会加上 over，say 是跟着指针写的一句「放下会怎样」，still 是指着这里时不滚页面
   * opt.drop(held, aim)   松手放下。取消、放在空白处不会叫它
   * opt.hold(on)          从按下到松手这一段，页面不能重画：按下那一下常常正好碰上切回窗口的刷新，节点被换掉就抓不起来、也点不中
   * opt.onStart(held) / opt.onEnd(dropped)  开始拖、拖完了（放下前先叫 onEnd，dropped 是真放下了）
   */
  function attach(host, opt) {
    let press = null, held = null, aim = null, ghost = null, say = null, frame = 0, last = 0, carry = 0, armed = null, dragged = false;
    const point = { x: 0, y: 0 };

    function onDown(e) {
      if (held || press || e.button !== 0 || e.isPrimary === false) return;
      const got = opt.pick(e.target);
      if (!got) return;
      press = { got: got, x: e.clientX, y: e.clientY, id: e.pointerId };
      listen(true);
      opt.hold(true);
    }

    function onMove(e) {
      if (!(press || held) || e.pointerId !== (press || held).id) return;
      point.x = e.clientX;
      point.y = e.clientY;
      if (press) {
        if (Math.hypot(point.x - press.x, point.y - press.y) < START) return;
        begin();
      }
      e.preventDefault();
      follow();
    }

    function begin() {
      const box = press.got.el.getBoundingClientRect();
      held = Object.assign({}, press.got, { id: press.id, dx: press.x - box.left, dy: press.y - box.top });
      const view = opt.view();
      // 起点本来就贴着边（比如吸在底部的那条）：先离开边缘，或再往外推一段，才开始滚
      armed = edgeSpeed(press.y, view.top, view.bottom) ? press.y : null;
      press = null;
      try { host.setPointerCapture(held.id); } catch (_) { /* 指针已经没了 */ }
      ghost = document.createElement('div');
      ghost.className = 'dispatch-section board-ghost';
      ghost.style.width = box.width + 'px';
      const copy = held.el.cloneNode(true);
      copy.querySelectorAll('input').forEach(function (x) { x.remove(); }); // 同名单选混进来会把原来那个顶掉
      ghost.appendChild(copy);
      ghost.setAttribute('aria-hidden', 'true');
      ghost.inert = true;
      say = document.createElement('span');
      say.className = 'board-say';
      ghost.appendChild(say);
      (host.closest('[data-plugin]') || host).appendChild(ghost); // 外壳只让插件的样式管自己那一页，挂到外面就没样子了
      document.body.classList.add('board-dragging');
      held.el.classList.add('dragging');
      last = carry = 0;
      dragged = true;
      opt.onStart(held);
      frame = requestAnimationFrame(tick);
    }

    // 页面自己滚的时候指针没动，落点也会变，所以每一帧都重算
    function tick(now) {
      if (!held) return;
      if (!host.isConnected || !host.getClientRects().length) return finish(false); // 切到别的页了
      const scroller = opt.scroller(), view = opt.view();
      let speed = edgeSpeed(point.y, view.top, view.bottom);
      if (armed !== null) {
        if (!speed || (speed > 0 ? point.y > armed + 12 : point.y < armed - 12)) armed = null;
        else speed = 0;
      }
      if (aim && aim.still) speed = 0;
      carry = speed ? carry + speed * Math.min(50, last ? now - last : 16) / 1000 : 0;
      const step = Math.trunc(carry);
      if (step) { scroller.scrollTop += step; carry -= step; }
      last = now;
      follow();
      frame = requestAnimationFrame(tick);
    }

    function follow() {
      ghost.style.transform = 'translate(' + Math.round(point.x - held.dx) + 'px,' + Math.round(point.y - held.dy) + 'px)';
      const next = opt.aim(held, point.x, point.y);
      if (aim && aim.box && (!next || next.box !== aim.box)) aim.box.classList.remove('over');
      aim = next || null;
      if (aim && aim.box) aim.box.classList.add('over');
      say.textContent = aim ? aim.say : '';
      say.hidden = !aim;
    }

    function finish(drop) {
      const got = held, to = aim;
      press = held = aim = null;
      if (!got) return;
      cancelAnimationFrame(frame);
      ghost.remove();
      document.body.classList.remove('board-dragging');
      got.el.classList.remove('dragging');
      if (to && to.box) to.box.classList.remove('over');
      try { host.releasePointerCapture(got.id); } catch (_) { /* 已经放开了 */ }
      opt.onEnd(Boolean(drop && to));
      opt.hold(false);
      if (drop && to) opt.drop(got, to);
    }

    function onUp(e) {
      if ((press || held) && e.pointerId !== (press || held).id) return;
      if (held) { point.x = e.clientX; point.y = e.clientY; follow(); }
      const plain = Boolean(press);
      finish(true);
      // 紧跟着还有一次点击：拖出来的不算点，等它过去再撤监听；没拖的要让它点中，过去了才放开重画
      setTimeout(function () {
        if (press || held) return;
        listen(false);
        if (plain) opt.hold(false);
      }, 0);
    }
    function onCancel() {
      const plain = Boolean(press);
      finish(false);
      listen(false);
      if (plain) opt.hold(false);
    }
    function onBlur(e) { if (e.target === window) onCancel(); } // 切到别的程序去了；页面里谁失去焦点不算
    function onKey(e) {
      if (!held || e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      finish(false); // 键还按着：监听留到松手，那次松手也不算点击
    }
    function onWheel(e) {
      if (!held || e.ctrlKey) return;
      e.preventDefault();
      armed = point.y; // 自己在滚了，贴边自动滚就让开，免得往回拉或多走一段；指针离开边缘、或再往外推一段才接着滚
      const scroller = opt.scroller();
      scroller.scrollTop += e.deltaY * (e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? scroller.clientHeight : 1);
    }
    function onClick(e) {
      if (!dragged) return;
      e.preventDefault();
      e.stopPropagation();
    }

    const EVENTS = [['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onCancel], ['blur', onBlur], ['keydown', onKey], ['wheel', onWheel], ['click', onClick]];
    function listen(on) {
      EVENTS.forEach(function (x) { window[on ? 'addEventListener' : 'removeEventListener'](x[0], x[1], { capture: true, passive: false }); });
      if (on) dragged = false;
    }

    host.addEventListener('pointerdown', onDown);
    host.addEventListener('dragstart', function (e) { e.preventDefault(); });
  }

  return { attach: attach, edgeSpeed: edgeSpeed };
})();
