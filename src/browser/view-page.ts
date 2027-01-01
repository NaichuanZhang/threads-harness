// ---------------------------------------------------------------------------
// Browser — self-contained live view page
//
// Canvas + JPEG frames over /ws/browser/:id, with Take control and Close
// (two-click confirm) in the header. While a human holds control a hand-back
// bar sits below the canvas: single-select chips, a note (max 500) and Hand
// back; Enter in the note sends, Esc hands back with nothing said. The note
// field stops key propagation, so only the canvas ever forwards input to the
// page. Input is mapped from canvas CSS pixels onto the fixed 1280x800 viewport.
// ---------------------------------------------------------------------------

import { VIEWPORT } from "./launch.js";
import { DEFAULT_HANDBACK_OPTIONS, HANDBACK_NOTE_MAX } from "./handback.js";

function jsString(value: string): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

const STYLE = `
*{box-sizing:border-box}
body{margin:0;background:#111214;color:#dbdee1;font:14px/1.4 system-ui,sans-serif}
header{display:flex;gap:10px;align-items:center;padding:8px 12px;background:#1e1f22;flex-wrap:wrap}
#dot{width:10px;height:10px;border-radius:50%;background:#80848e}
#dot.live{background:#23a55a}#dot.down{background:#f23f43}
#state{font-weight:600}
#url{flex:1;min-width:200px;color:#949ba4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
button{background:#4e5058;color:#fff;border:0;border-radius:4px;padding:6px 12px;cursor:pointer;font:inherit}
button.primary{background:#5865f2}button.ok{background:#248046}button.danger{background:#da373c}
button:disabled{opacity:.4;cursor:default}
main{padding:12px;display:flex;justify-content:center}
#wrap{position:relative;width:100%;max-width:${VIEWPORT.width}px}
canvas{width:100%;height:auto;display:block;background:#000;outline:none;border:2px solid transparent;border-radius:4px}
canvas.control{border-color:#eb459e;cursor:crosshair;touch-action:none;user-select:none;-webkit-user-select:none}
#note{text-align:center;color:#949ba4;padding:0 12px 12px}
#hb{display:flex;gap:8px;align-items:center;flex-wrap:wrap;max-width:${VIEWPORT.width}px;margin:0 auto 12px;padding:10px 12px;background:#1e1f22;border:2px solid #eb459e;border-radius:6px}
#hb[hidden]{display:none}
#chips{display:flex;gap:6px;flex-wrap:wrap}
.chip{background:#2b2d31;border:1px solid #4e5058;border-radius:14px;padding:4px 10px}
.chip[aria-pressed=true]{background:#5865f2;border-color:#5865f2}
#hbnote{flex:1;min-width:220px;background:#111214;color:#dbdee1;border:1px solid #4e5058;border-radius:4px;padding:6px 8px;font:inherit}
#hberr{color:#f23f43;width:100%}
#hberr:empty{display:none}
`;

const SCRIPT = `
(function () {
  var W = ${VIEWPORT.width}, H = ${VIEWPORT.height};
  var token = new URLSearchParams(location.search).get('t') || '';
  var cv = document.getElementById('cv'), ctx = cv.getContext('2d');
  var dot = document.getElementById('dot'), stateEl = document.getElementById('state');
  var urlEl = document.getElementById('url'), note = document.getElementById('note');
  var bTake = document.getElementById('take'), bClose = document.getElementById('close');
  var hb = document.getElementById('hb'), chipsEl = document.getElementById('chips'), hbNote = document.getElementById('hbnote');
  var hbSend = document.getElementById('hbsend'), hbErr = document.getElementById('hberr');
  var DEFAULT_OPTIONS = ${JSON.stringify(DEFAULT_HANDBACK_OPTIONS).replace(/</g, "\\u003c")};
  var ws = null, state = 'connecting', retry = 0, seq = 0, drawn = 0, lastMove = 0;
  var activePointer = null, pendingMove = null, touches = {}, touchCount = 0, twoFinger = null;
  var lastClick = { time: 0, x: 0, y: 0, button: '', count: 0 };
  // A finger that has just come down. Until it moves, is lifted or stays for a while it
  // may be the first of two, and a press would click what is below it.
  var waitingTouch = null, TOUCH_WAIT_MS = 120, TOUCH_SLOP = 10;
  var optionsKey = '', choice = null, pending = false, closeArmed = null;
  var LABEL = { running: 'Agent driving', paused: 'Paused', 'needs-human': 'Needs you', 'human-control': 'Human in control', closed: 'Closed' };

  function inControl() { return state === 'human-control'; }
  function send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
  function setConn(kind, text) { dot.className = kind; if (text) note.textContent = text; }
  function resetPointerState() { dropWaitingTouch(); activePointer = null; pendingMove = null; touches = {}; touchCount = 0; twoFinger = null; }
  function focusCanvas() { try { cv.focus({ preventScroll: true }); } catch (err) { cv.focus(); } }

  function applyState(m) {
    state = m.state;
    stateEl.textContent = LABEL[state] || state;
    urlEl.textContent = (m.title ? m.title + ' — ' : '') + (m.url || '');
    bTake.disabled = state === 'human-control' || state === 'closed';
    bClose.disabled = state === 'closed';
    cv.classList.toggle('control', inControl());
    if (!inControl()) resetPointerState();
    renderChips(Array.isArray(m.options) && m.options.length ? m.options : DEFAULT_OPTIONS);
    if (inControl() && hb.hidden) { hbErr.textContent = ''; pending = false; hbSend.disabled = false; }
    hb.hidden = !inControl();
    if (state === 'closed') setConn('down', 'The browser is closed.');
    else if (inControl()) note.textContent = 'You have control: click, type and scroll on the page. Hand back below when you are finished.';
    else if (state === 'needs-human') note.textContent = 'The agent is waiting for you: ' + (m.reason || '') + ' Take control, then hand back.';
    else note.textContent = 'Watching live. Take control to click and type.';
  }

  function renderChips(options) {
    var key = JSON.stringify(options);
    if (key === optionsKey) return;
    optionsKey = key;
    choice = null;
    while (chipsEl.firstChild) chipsEl.removeChild(chipsEl.firstChild);
    options.forEach(function (opt) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = String(opt);
      b.setAttribute('aria-pressed', 'false');
      b.onclick = function () {
        choice = choice === opt ? null : opt;
        Array.prototype.forEach.call(chipsEl.children, function (c) { c.setAttribute('aria-pressed', String(c === b && choice !== null)); });
      };
      chipsEl.appendChild(b);
    });
  }

  function handBack(silent) {
    if (pending || !inControl()) return;
    var msg = { t: 'handback' };
    if (!silent) {
      if (choice !== null) msg.choice = choice;
      var text = hbNote.value.trim();
      if (text) msg.note = text.slice(0, ${HANDBACK_NOTE_MAX});
    }
    pending = true;
    hbSend.disabled = true;
    hbErr.textContent = '';
    send(msg);
  }

  function draw(buf) {
    var mine = ++seq;
    createImageBitmap(new Blob([buf], { type: 'image/jpeg' })).then(function (bmp) {
      if (mine < drawn) { bmp.close(); return; }
      drawn = mine;
      ctx.drawImage(bmp, 0, 0, W, H);
      bmp.close();
    }).catch(function () {});
  }

  function connect() {
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    var id = location.pathname.split('/').pop();
    ws = new WebSocket(proto + location.host + '/ws/browser/' + encodeURIComponent(id) + '?t=' + encodeURIComponent(token));
    ws.binaryType = 'arraybuffer';
    ws.onopen = function () { retry = 0; setConn('live'); };
    ws.onmessage = function (ev) {
      if (typeof ev.data === 'string') {
        try {
          var m = JSON.parse(ev.data);
          if (m.t === 'state') applyState(m);
          else if (m.t === 'handback') { pending = false; hbSend.disabled = false; hbNote.value = ''; optionsKey = ''; }
          else if (m.t === 'error') { pending = false; hbSend.disabled = false; hbErr.textContent = String(m.error || 'Refused.'); }
        } catch (e) {}
      } else draw(ev.data);
    };
    ws.onclose = function () {
      if (state === 'closed') return;
      setConn('down', 'Disconnected — reconnecting…');
      if (retry < 6) { retry++; setTimeout(connect, 1000 * retry); }
      else note.textContent = 'Disconnected. The link may have expired; ask for a new Live view in Discord.';
    };
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function pt(e) {
    var r = cv.getBoundingClientRect();
    if (!r.width || !r.height) return { x: 0, y: 0 };
    return { x: clamp((e.clientX - r.left) * W / r.width, 0, W), y: clamp((e.clientY - r.top) * H / r.height, 0, H) };
  }
  function mods(e) { return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0); }
  var BTN = ['left', 'middle', 'right'];
  var BTN_MASK = { left: 1, middle: 4, right: 2 };

  function sendMouse(type, p, extra) {
    if (!inControl()) return;
    var m = { t: 'mouse', type: type, x: p.x, y: p.y, button: 'none', buttons: 0, clickCount: 1, modifiers: 0 };
    if (extra) for (var k in extra) m[k] = extra[k];
    send(m);
  }

  function nextClickCount(p, btn) {
    var now = Date.now(), dx = p.x - lastClick.x, dy = p.y - lastClick.y;
    var count = (now - lastClick.time <= 500 && btn === lastClick.button && dx * dx + dy * dy <= 64)
      ? Math.min(3, lastClick.count + 1)
      : 1;
    lastClick = { time: now, x: p.x, y: p.y, button: btn, count: count };
    return count;
  }

  function touchMidpoint() {
    var ids = Object.keys(touches), sx = 0, sy = 0;
    for (var i = 0; i < ids.length; i++) { sx += touches[ids[i]].x; sy += touches[ids[i]].y; }
    return ids.length ? { x: sx / ids.length, y: sy / ids.length } : { x: 0, y: 0 };
  }

  function releaseActivePointer(p, modifiers, buttons) {
    if (!activePointer) return;
    var ap = activePointer;
    activePointer = null;
    var endPos = p || (pendingMove ? { x: pendingMove.x, y: pendingMove.y } : { x: ap.x, y: ap.y });
    if (pendingMove || Math.abs(endPos.x - ap.lastSentX) > 0.5 || Math.abs(endPos.y - ap.lastSentY) > 0.5) {
      sendMouse('mouseMoved', endPos, { button: ap.button, buttons: ap.buttons, clickCount: 0, modifiers: modifiers });
      lastMove = Date.now();
    }
    pendingMove = null;
    sendMouse('mouseReleased', endPos, { button: ap.button, buttons: buttons, clickCount: ap.clickCount, modifiers: modifiers });
  }

  function press(id, type, p, btn, buttons, modifiers) {
    var count = nextClickCount(p, btn);
    if (type === 'touch') sendMouse('mouseMoved', p, { button: 'none', buttons: 0, clickCount: 0, modifiers: modifiers });
    activePointer = { id: id, button: btn, buttons: buttons, x: p.x, y: p.y, lastSentX: p.x, lastSentY: p.y, modifiers: modifiers, clickCount: count };
    pendingMove = null;
    // What a finger did until now is a move of its own, and goes out at once.
    lastMove = type === 'touch' ? 0 : Date.now();
    sendMouse('mousePressed', p, { button: btn, buttons: buttons, clickCount: count, modifiers: modifiers });
  }

  function dropWaitingTouch() {
    if (waitingTouch) clearTimeout(waitingTouch.timer);
    waitingTouch = null;
  }
  function pressWaitingTouch() {
    var w = waitingTouch;
    dropWaitingTouch();
    if (w && inControl()) press(w.id, 'touch', w.p, 'left', 1, w.modifiers);
  }

  cv.addEventListener('pointerdown', function (e) {
    var p = pt(e);
    focusCanvas();
    if (!inControl()) return;
    e.preventDefault();
    try { if (cv.setPointerCapture) cv.setPointerCapture(e.pointerId); } catch (err) {}
    if (e.pointerType === 'touch') {
      touches[e.pointerId] = p;
      touchCount = Object.keys(touches).length;
      if (touchCount >= 2) {
        dropWaitingTouch();
        releaseActivePointer(null, mods(e), 0);
        twoFinger = touchMidpoint();
        return;
      }
      if (!twoFinger) waitingTouch = { id: e.pointerId, p: p, modifiers: mods(e), timer: setTimeout(pressWaitingTouch, TOUCH_WAIT_MS) };
      return;
    }
    var btn = BTN[e.button];
    if (btn) press(e.pointerId, e.pointerType, p, btn, e.buttons || BTN_MASK[btn], mods(e));
  });

  cv.addEventListener('pointermove', function (e) {
    if (!inControl()) return;
    var p = pt(e);
    if (e.pointerType === 'touch' && touches[e.pointerId]) {
      touches[e.pointerId] = p;
      if (twoFinger) {
        e.preventDefault();
        if (touchCount >= 2) {
          var mid = touchMidpoint();
          var dx = twoFinger.x - mid.x, dy = twoFinger.y - mid.y;
          twoFinger = mid;
          if (dx || dy) sendMouse('mouseWheel', mid, { button: 'none', buttons: 0, clickCount: 0, modifiers: mods(e), deltaX: dx, deltaY: dy });
        }
        return;
      }
      if (waitingTouch) {
        if (Math.abs(p.x - waitingTouch.p.x) < TOUCH_SLOP && Math.abs(p.y - waitingTouch.p.y) < TOUCH_SLOP) return;
        pressWaitingTouch();
      }
    }
    if (activePointer && activePointer.id === e.pointerId) {
      e.preventDefault();
      var m = mods(e);
      var buttons = e.buttons || activePointer.buttons;
      activePointer.x = p.x;
      activePointer.y = p.y;
      activePointer.modifiers = m;
      var now = Date.now();
      if (now - lastMove < 33) {
        pendingMove = { x: p.x, y: p.y, button: activePointer.button, buttons: buttons, modifiers: m };
        return;
      }
      lastMove = now;
      pendingMove = null;
      activePointer.lastSentX = p.x;
      activePointer.lastSentY = p.y;
      sendMouse('mouseMoved', p, { button: activePointer.button, buttons: buttons, clickCount: 0, modifiers: m });
      return;
    }
    if (e.pointerType === 'touch') return;
    var nowHover = Date.now();
    if (nowHover - lastMove < 33) return;
    lastMove = nowHover;
    var hBtn = e.buttons & 1 ? 'left' : (e.buttons & 2 ? 'right' : (e.buttons & 4 ? 'middle' : 'none'));
    sendMouse('mouseMoved', p, { button: hBtn, buttons: e.buttons, clickCount: 0, modifiers: mods(e) });
  });

  function onPointerEnd(e) {
    if (e.pointerType === 'touch' && touches[e.pointerId]) {
      delete touches[e.pointerId];
      touchCount = Object.keys(touches).length;
      if (touchCount === 0) twoFinger = null;
      // A tap. One that the system took away, such as for its own gesture, is none.
      if (waitingTouch && waitingTouch.id === e.pointerId) {
        if (e.type === 'pointercancel') dropWaitingTouch();
        else pressWaitingTouch();
      }
    }
    if (!activePointer || activePointer.id !== e.pointerId) return;
    if (inControl()) e.preventDefault();
    var p = pt(e);
    releaseActivePointer(p, mods(e), e.type === 'pointercancel' ? 0 : e.buttons);
    try { if (cv.hasPointerCapture && cv.hasPointerCapture(e.pointerId)) cv.releasePointerCapture(e.pointerId); } catch (err) {}
  }
  cv.addEventListener('pointerup', onPointerEnd);
  cv.addEventListener('pointercancel', onPointerEnd);
  cv.addEventListener('lostpointercapture', function (e) {
    if (activePointer && activePointer.id === e.pointerId) {
      releaseActivePointer(null, activePointer.modifiers, 0);
    }
  });

  cv.addEventListener('wheel', function (e) {
    if (!inControl()) return;
    e.preventDefault();
    sendMouse('mouseWheel', pt(e), { button: 'none', buttons: e.buttons, clickCount: 0, modifiers: mods(e), deltaX: e.deltaX, deltaY: e.deltaY });
  }, { passive: false });
  cv.addEventListener('contextmenu', function (e) { if (inControl()) e.preventDefault(); });

  function key(type, e) {
    if (!inControl()) return;
    if ((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V')) return;
    e.preventDefault();
    var text = !e.ctrlKey && !e.metaKey && e.key.length === 1 ? e.key : (e.key === 'Enter' ? '\\r' : undefined);
    send({ t: 'key', type: type, key: e.key, code: e.code, keyCode: e.keyCode, text: type === 'keyDown' ? text : undefined, modifiers: mods(e) });
  }
  cv.addEventListener('keydown', function (e) { key('keyDown', e); });
  cv.addEventListener('keyup', function (e) { key('keyUp', e); });
  cv.addEventListener('paste', function (e) {
    if (!inControl()) return;
    var text = (e.clipboardData || window.clipboardData).getData('text');
    if (text) { e.preventDefault(); send({ t: 'text', text: text }); }
  });

  bTake.onclick = function () { send({ t: 'take' }); focusCanvas(); };
  bClose.onclick = function () {
    if (closeArmed) {
      clearTimeout(closeArmed);
      closeArmed = null;
      bClose.textContent = 'Close';
      send({ t: 'close' });
      return;
    }
    bClose.textContent = 'Click again to close';
    closeArmed = setTimeout(function () { closeArmed = null; bClose.textContent = 'Close'; }, 4000);
  };
  hbSend.onclick = function () { handBack(false); };
  ['keydown', 'keyup', 'keypress'].forEach(function (type) {
    hbNote.addEventListener(type, function (e) {
      e.stopPropagation();
      if (type !== 'keydown') return;
      if (e.key === 'Enter') { e.preventDefault(); handBack(false); }
      else if (e.key === 'Escape') { e.preventDefault(); handBack(true); }
    });
  });
  hbNote.addEventListener('paste', function (e) { e.stopPropagation(); });
  setInterval(function () { if (inControl()) send({ t: 'ping' }); }, 30000);

  connect();
})();
`;

export function renderViewerPage(browserId: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Threads Harness browser ${browserId}</title>
<style>${STYLE}</style>
</head>
<body>
<header>
  <span id="dot"></span><span id="state">Connecting…</span><span id="url"></span>
  <button id="take" class="primary" disabled>Take control</button>
  <button id="close" class="danger">Close</button>
</header>
<main><div id="wrap"><canvas id="cv" width="${VIEWPORT.width}" height="${VIEWPORT.height}" tabindex="0"></canvas></div></main>
<div id="hb" hidden>
  <div id="chips" role="group" aria-label="Outcome"></div>
  <input id="hbnote" type="text" maxlength="${HANDBACK_NOTE_MAX}" autocomplete="off" placeholder="Note for the agent (optional). Enter sends, Esc hands back silently" aria-label="Note for the agent">
  <button id="hbsend" class="ok">Hand back</button>
  <div id="hberr" role="alert"></div>
</div>
<div id="note">Connecting…</div>
<script>window.__BROWSER_ID__ = ${jsString(browserId)};</script>
<script>${SCRIPT}</script>
</body>
</html>`;
}

export function renderViewerError(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Browser viewer</title><style>${STYLE}</style></head><body><main><p>${message
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")}</p></main></body></html>`;
}
