// The dark background, in two parts. Behind the hero, small Discord threads grow
// in white lines, collect reactions, fade and start over. Below it, one thread
// line follows the scroll and turns off to each heading.
(function () {
  "use strict";

  var root = document.documentElement;
  var calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function rect(el) {
    var r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top + window.scrollY, bottom: r.bottom + window.scrollY };
  }

  // ---- Behind the hero ----

  function background(hero) {
    var canvas = document.createElement("canvas");
    var ctx = window.Path2D && canvas.getContext("2d");
    if (!ctx || !ctx.roundRect) return;

    var FPS = 30;
    var EDGE = 20; // px kept free at the sides of the page
    var SPINE = 11, REPLY = 42, TEXT = 62; // x of the line, the reply's avatar, its words
    var FIRST = 78, STEP = 42, EXTRA = 26; // y of the first reply, the next one, room for a reaction
    var PEOPLE = ["👍", "🎉", "❤️", "👀", "🙌", "🔥", "💯", "🙏"];

    var white = getComputedStyle(root).getPropertyValue("--white").trim();
    var font = getComputedStyle(root).getPropertyValue("--font-body").trim();
    var emojiFont = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
    var mark = new Path2D();
    document.querySelectorAll("#mark path").forEach(function (path) { mark.addPath(new Path2D(path.getAttribute("d"))); });

    var threads = [];
    var mouse = { x: -999, y: -999, glow: 0, near: false };
    var clock = 0;
    var W, H;

    canvas.className = "threads";
    canvas.setAttribute("aria-hidden", "true");
    document.body.insertBefore(canvas, document.body.firstChild);

    // Random numbers that repeat for the same seed, so a resize changes nothing else.
    function dice(seed) {
      return function (from, to) {
        seed = (seed + 0x6d2b79f5) | 0;
        var n = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        n = (n + Math.imul(n ^ (n >>> 7), 61 | n)) ^ n;
        return from + ((n ^ (n >>> 14)) >>> 0) / 4294967296 * (to - from);
      };
    }

    function height(replies) {
      return FIRST + (replies - 1) * STEP + 12 + (replies > 1 ? EXTRA : 0);
    }

    // Puts threads beside the hero's text, two a side. Where the text takes the
    // full width, one goes above it and one below, if there is space to spare.
    function place() {
      var top = document.querySelector("[data-top]").offsetHeight, bottom = rect(hero).bottom;
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = root.clientWidth;
      H = Math.ceil(bottom);
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.height = H + "px";
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      threads = [];

      var button = hero.querySelector("[data-pause]"), corner = rect(button);
      var text = Array.prototype.filter.call(hero.children, function (el) { return el !== button; }).map(rect);
      var last = text[text.length - 1], tall = bottom - top;

      function add(right, y, replies, a, b, lean) {
        var w = Math.min(250, b - a), slack = (b - a - w) * lean, order = threads.length;
        threads.push({ order: order, x: right ? b - w - slack : a + slack, y: y, w: w, replies: replies, light: order % 3 ? 1 : 0.72, seed: 11 + order * 7, delay: 0.5 + [0, 3, 1.5, 4.5][order], from: 0, turn: 0 });
        write(threads[order]);
      }

      if (text[0].left < 230) {
        [[top, text[0].top], [last.bottom, bottom]].forEach(function (band, below) {
          var n = 3;
          while (n && height(n) + 44 > band[1] - band[0]) n--;
          if (n) add(!!below, band[0] + (band[1] - band[0] - height(n)) / 2, n, EDGE, (below && !button.hidden ? corner.left : W - EDGE) - 16, 0.15);
        });
        return;
      }
      [[3, 3], [2, 3]].forEach(function (sizes, right) {
        var y = top + 14 + tall * (right ? 0.13 : 0.03);
        sizes.forEach(function (n, second) {
          while (n > 1 && y + height(n) > bottom - 60) n--;
          if (y + height(n) > bottom - 60) return;
          var edge = right ? 0 : W;
          text.forEach(function (r) {
            if (r.bottom + 16 < y || r.top - 16 > y + height(n)) return;
            edge = right ? Math.max(edge, r.right + 44) : Math.min(edge, r.left - 44);
          });
          if (right) add(true, y, n, Math.max(edge, W * 0.56), W - EDGE, second ? 0.9 : 0.2);
          else add(false, y, n, EDGE, Math.min(edge, W * 0.44), second ? 0.9 : 0.2);
          y += height(n) + Math.max(40, tall * 0.15);
        });
      });
    }

    // Decides one round of a thread: what is said, how long it takes, who reacts.
    function write(thread) {
      var roll = dice(thread.seed + thread.turn * 101);
      function words(max) {
        var list = [], x = 0, end = max * roll(0.5, 1);
        while (x < end - 12) {
          var w = Math.min(roll(9, 34), end - x);
          list.push([x, w]);
          x += w + 6;
        }
        return list;
      }
      // In turn, so threads next to each other never get the same reaction.
      var next = thread.order * 2 + thread.turn * 3;
      function person() { return PEOPLE[next++ % PEOPLE.length]; }

      var t = 1.8, y = FIRST, liked = Math.floor(roll(0, thread.replies));
      var first = { x: 30, y: 11, r: 11, bot: false, at: 0, words: 0.2, name: roll(34, 58), text: words(thread.w - 34) };
      var says = [first], pills = [{ x: 30, y: 31, emoji: "🔵", count: 1, at: 1.2 }];
      for (var i = 0; i < thread.replies; i++) {
        var bot = i % 2 === 0;
        var said = { x: TEXT, y: y, r: 9, bot: bot, line: t, at: t + 0.55, words: t + (bot ? roll(1.9, 2.6) : roll(1.2, 1.7)), name: bot ? 46 : roll(28, 44), text: words(thread.w - TEXT - 4) };
        says.push(said);
        t = said.words + roll(1, 1.9);
        if (thread.replies > 1 && i === liked) {
          pills.push({ x: TEXT, y: y + 14, emoji: person(), count: Math.floor(roll(1, 4)), at: t, burst: true });
          t += 0.8;
          y += EXTRA;
        }
        y += STEP;
      }
      pills[0].done = t + 0.4; // the bot swaps its reaction for a check mark
      if (roll(0, 1) > 0.35) pills.push({ x: 76, y: 31, emoji: person(), count: Math.floor(roll(1, 6)), at: t + 1.6, burst: true });
      thread.script = { says: says, pills: pills, full: t + 4, fade: t + roll(11, 16) };
    }

    function ease(p) { return p <= 0 ? 0 : p >= 1 ? 1 : 1 - Math.pow(1 - p, 3); }
    function pop(p) { return p <= 0 ? 0 : p >= 1 ? 1 : 1 + 2.9 * Math.pow(p - 1, 3) + 1.9 * Math.pow(p - 1, 2); }

    function draw(thread, now) {
      var s = thread.script, t = now;
      if (t < 0) return;
      var life = 1 - ease((t - s.fade) / 1.2);
      var glow = 0;
      function alpha(a, y) {
        var dx = mouse.x - thread.x - 90, dy = mouse.y - thread.y - y;
        glow = mouse.glow * Math.exp(-(dx * dx + dy * dy) / 26000);
        ctx.globalAlpha = Math.min(1, a * life * thread.light * (1 + glow * 1.5));
      }
      function dash(x, y, w) { ctx.beginPath(); ctx.moveTo(x + 1, y); ctx.lineTo(x + Math.max(1.1, w - 1), y); ctx.stroke(); }

      ctx.save();
      ctx.translate(thread.x, thread.y);
      ctx.strokeStyle = ctx.fillStyle = white;
      ctx.lineCap = "round";

      var from = 27;
      s.says.forEach(function (m) {
        // The line comes down from the first message and curves into the reply.
        if (m.line !== undefined && t > m.line) {
          var long = m.y - 10 - from + 22.7, p = ease((t - m.line) / 0.7);
          ctx.beginPath();
          ctx.moveTo(SPINE, from);
          ctx.lineTo(SPINE, m.y - 10);
          ctx.quadraticCurveTo(SPINE, m.y, SPINE + 10, m.y);
          ctx.lineTo(REPLY - 14, m.y);
          ctx.lineWidth = 1.5;
          alpha(0.3, m.y);
          ctx.setLineDash([Math.max(0.01, long * p), 999]);
          ctx.stroke();
          var hot = 1 - (t - m.line - 0.5) / 0.7;
          if (hot > 0) {
            alpha(0.75 * Math.min(1, hot), m.y);
            ctx.setLineDash([Math.min(16, long * p) || 0.01, 999]);
            ctx.lineDashOffset = -Math.max(0, long * p - 16);
            ctx.stroke();
            ctx.lineDashOffset = 0;
          }
          ctx.setLineDash([]);
          from = m.y - 10;
        }
        if (t < m.at) return;

        var shown = ease((t - m.at) / 0.35), x = m.line === undefined ? SPINE : REPLY;
        ctx.lineWidth = 1.5;
        alpha(0.34 * shown, m.y);
        ctx.beginPath();
        ctx.arc(x, m.y, m.r, 0, Math.PI * 2);
        ctx.stroke();
        if (m.bot) {
          alpha(0.6 * shown, m.y);
          ctx.save();
          ctx.translate(x - 6, m.y - 6);
          ctx.scale(0.06, 0.06);
          ctx.fill(mark);
          ctx.restore();
        }

        if (t < m.words) {
          for (var i = 0; i < 3 && m.line !== undefined; i++) {
            alpha((0.22 + 0.45 * Math.max(0, Math.sin(t * 6.5 - i * 0.9))) * shown, m.y);
            ctx.beginPath();
            ctx.arc(m.x + 3 + i * 8, m.y, 2, 0, Math.PI * 2);
            ctx.fill();
          }
          return;
        }
        var typed = (t - m.words) * 330;
        ctx.lineWidth = 2;
        alpha(0.36, m.y);
        dash(m.x, m.y - 6, Math.min(typed, m.name));
        alpha(0.2, m.y);
        m.text.forEach(function (word) {
          if (typed - 20 > word[0]) dash(m.x + word[0], m.y + 6, Math.min(word[1], typed - 20 - word[0]));
        });
      });

      s.pills.forEach(function (pill) {
        if (t < pill.at) return;
        var done = pill.done && t > pill.done, since = t - (done ? pill.done : pill.at);
        var grow = pop((t - pill.at) / 0.4), hop = pop(since / 0.45);
        var emoji = done ? "✅" : pill.emoji, wide = 40;
        ctx.save();
        ctx.translate(pill.x + wide / 2, pill.y + 11);
        ctx.scale(grow, grow);
        alpha(0.05, pill.y);
        ctx.beginPath();
        ctx.roundRect(-wide / 2, -11, wide, 22, 7);
        ctx.fill();
        alpha(0.2, pill.y);
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.textBaseline = "middle";
        ctx.textAlign = "center";
        alpha(0.6, pill.y);
        ctx.font = "500 11px " + font;
        ctx.fillText(String(pill.count), 10, 0.5);
        alpha(0.85, pill.y);
        ctx.translate(-7, 0.5);
        ctx.scale(hop, hop);
        ctx.font = "13px " + emojiFont;
        ctx.fillText(emoji, 0, 0);
        ctx.restore();

        // A few copies float up, as when someone reacts in Discord.
        for (var i = 0; i < 3 && pill.burst; i++) {
          var p = (since - i * 0.3) / 1.8;
          if (p <= 0 || p >= 1) continue;
          alpha(0.85 * Math.min(1, p * 6) * (1 - p), pill.y);
          ctx.font = 11 + i * 2 + "px " + emojiFont;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(emoji, pill.x + 13 + (i - 1) * 16 * ease(p) + Math.sin(p * 5 + i * 2) * 4, pill.y + 4 - ease(p) * Math.min(34 + i * 10, pill.y));
        }
      });
      ctx.restore();
    }

    function paint() {
      ctx.clearRect(0, 0, W, H);
      threads.forEach(function (thread) {
        if (calm) return draw(thread, thread.script.full);
        var now = clock - thread.delay - thread.from;
        while (now > thread.script.fade + 2) {
          thread.from += thread.script.fade + 2;
          thread.turn++;
          write(thread);
          now = clock - thread.delay - thread.from;
        }
        draw(thread, now);
      });
    }

    function again() { place(); paint(); }
    again();
    if (window.ResizeObserver) new ResizeObserver(again).observe(hero);
    window.addEventListener("resize", again);
    if (calm) return;

    var button = hero.querySelector("[data-pause]");
    var paused = false, seen = true, running = false, last = 0;

    function run() {
      if (running || paused || !seen) return;
      running = true;
      last = 0;
      requestAnimationFrame(function tick(now) {
        if (paused || !seen) { running = false; return; }
        requestAnimationFrame(tick);
        if (last && now - last < 1000 / FPS - 2) return;
        clock += last ? Math.min(now - last, 100) / 1000 : 0;
        last = now;
        mouse.glow += ((mouse.near ? 1 : 0) - mouse.glow) * 0.12;
        paint();
      });
    }

    // The button is there only while something moves.
    function offer() { button.hidden = !threads.length; }
    offer();
    window.addEventListener("resize", offer);
    button.addEventListener("click", function () {
      paused = !paused;
      button.classList.toggle("paused", paused);
      button.setAttribute("aria-label", paused ? "Play the background" : "Pause the background");
      run();
    });
    // Lines near the pointer light up a little.
    hero.parentNode.addEventListener("pointermove", function (event) {
      mouse.near = event.pointerType === "mouse" && event.pageY < H;
      if (mouse.near) { mouse.x = event.pageX; mouse.y = event.pageY; }
    });
    if (window.IntersectionObserver) {
      new IntersectionObserver(function (entries) {
        seen = entries[entries.length - 1].isIntersecting;
        run();
      }).observe(canvas);
    }
    again(); // once more, now that the button takes up room
    run();
  }

  // ---- Down the page ----

  function line(main) {
    var IN = 48, CURVE = 14, OUT = 12, MARK = 18; // px left of the headings: the line, its curve, its end; room for a reaction
    var headings = Array.prototype.slice.call(main.querySelectorAll("h2"));
    var start = main.querySelector("#film");
    if (!start || !headings.length) return;

    var holder = document.createElement("div");
    holder.className = "line";
    holder.setAttribute("aria-hidden", "true");
    holder.innerHTML = '<div class="line-shown"><svg><path/></svg><i></i></div>';
    document.body.insertBefore(holder, document.body.firstChild);
    var shown = holder.firstChild, path = holder.querySelector("path"), tip = holder.querySelector("i");
    var stops = [], length = 0, reached = 0, idle;

    // The bot reacts to a request when it picks it up, and again when it is done.
    // So do the demos: blue while one runs, a check mark when it has finished.
    headings.forEach(function (heading) {
      var demo = heading.closest("[data-demo], [data-question]"), stop = { heading: heading, y: 0 };
      stops.push(stop);
      if (!demo) return;
      var watched = demo.querySelector("[data-buttons]") || demo;
      stop.mark = document.createElement("span");
      holder.appendChild(stop.mark);
      stop.react = function () {
        var busy = watched === demo ? demo.classList.contains("playing") : !watched.classList.contains("off");
        var emoji = busy ? "🔵" : "✅";
        if (stop.mark.textContent === emoji) return;
        stop.mark.textContent = emoji;
        jump(stop.mark);
      };
      stop.react();
      if (window.MutationObserver) new MutationObserver(stop.react).observe(watched, { attributes: true, attributeFilter: ["class"] });
    });

    function jump(el) {
      if (calm || !el.animate) return;
      el.animate([{ transform: "scale(0.2)" }, { transform: "scale(1.35)", offset: 0.55 }, { transform: "none" }], { duration: 380, easing: "ease-out" });
    }

    function measure() {
      var left = headings[0].getBoundingClientRect().left;
      holder.hidden = left < 60;
      if (holder.hidden) return;
      var top = rect(start).top, d = "";
      stops.forEach(function (stop) {
        stop.y = Math.round(rect(stop.heading).top - top + parseFloat(getComputedStyle(stop.heading).lineHeight) / 2);
        d += "M1 " + (stop.y - CURVE) + "q0 " + CURVE + " " + CURVE + " " + CURVE + "H" + (IN - OUT - (stop.mark ? MARK : 0));
        if (stop.mark) stop.mark.style.top = stop.y + "px";
      });
      length = stops[stops.length - 1].y + 2;
      path.setAttribute("d", "M1 0V" + (length - 2 - CURVE) + d);
      holder.style.cssText = "left:" + (left - IN) + "px;top:" + top + "px;height:" + length + "px";
      follow();
    }

    function follow() {
      if (holder.hidden) return;
      var view = window.innerHeight, top = parseFloat(holder.style.top);
      var end = window.scrollY + view >= root.scrollHeight - 4;
      var now = calm || end ? length : Math.min(length, window.scrollY + view * 0.72 - top);
      if (now > reached) {
        tip.classList.add("on");
        clearTimeout(idle);
        idle = setTimeout(function () { tip.classList.remove("on"); }, 260);
      }
      reached = Math.max(reached, now, 0);
      shown.style.height = Math.min(reached, length) + "px";
      stops.forEach(function (stop) {
        if (!stop.mark || stop.on || reached < stop.y) return;
        stop.on = true;
        stop.mark.classList.add("on");
        jump(stop.mark);
      });
    }

    var waiting = false;
    window.addEventListener("scroll", function () {
      if (waiting) return;
      waiting = true;
      requestAnimationFrame(function () { waiting = false; follow(); });
    }, { passive: true });
    window.addEventListener("resize", measure);
    if (window.ResizeObserver) new ResizeObserver(measure).observe(main);
    measure();
  }

  var hero = document.querySelector("[data-threads]");
  if (hero) background(hero);
  line(document.getElementById("main"));
})();
