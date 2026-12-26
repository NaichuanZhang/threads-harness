// The hero logo starts as TV static and settles into the clean logo. While it
// settles, a canvas covers the SVG; after that the canvas is empty and idle.
(function () {
  "use strict";

  var tube = document.querySelector("[data-static]");
  var svg = tube && tube.querySelector("svg");
  if (!svg || !window.Path2D) return;

  var FPS = 24;
  var SETTLE = 4000; // ms from static to the clean logo on load
  var FLICKER = 1200; // ms the faint static on hover takes to clear
  var calm = window.matchMedia("(prefers-reduced-motion: reduce)");

  var css = getComputedStyle(document.documentElement);
  var color = {};
  ["bg", "logo", "brand", "white"].forEach(function (name) {
    color[name] = css.getPropertyValue("--" + name).trim();
  });

  var box = svg.viewBox.baseVal;
  var shape = new Path2D();
  svg.querySelectorAll("path").forEach(function (path) { shape.addPath(new Path2D(path.getAttribute("d"))); });

  var screen = layer(); // what is shown
  var ink = layer(); // letters filled with static
  var snow = layer(); // loose static around the letters
  var halo = layer(); // where loose static may appear
  var lines, grain, specks, holes;
  var W, H, padX, padY, scale, unit, sized;

  screen.canvas.setAttribute("aria-hidden", "true");
  tube.appendChild(screen.canvas);

  function layer() { return document.createElement("canvas").getContext("2d"); }
  function pick(list) { return list[Math.floor(Math.random() * list.length)]; }

  // A tile of random cells, a little wider than tall like analog noise.
  // Each cell takes a color from the list; null leaves it empty.
  function tile(colors) {
    var cells = 160, w = Math.max(1, Math.round(unit * 1.5)), t = layer();
    t.canvas.width = cells * w;
    t.canvas.height = cells * unit;
    for (var y = 0; y < cells; y++) {
      for (var x = 0; x < cells; x++) {
        var fill = pick(colors);
        if (!fill) continue;
        t.fillStyle = fill;
        t.fillRect(x * w, y * unit, w, unit);
      }
    }
    return t.canvas;
  }

  // Covers a layer with a tile, starting at a random place so no two frames match.
  function pour(target, image, mode, alpha) {
    var x = Math.floor(Math.random() * image.width), y = Math.floor(Math.random() * image.height);
    target.save();
    target.globalCompositeOperation = mode;
    target.globalAlpha = alpha;
    target.fillStyle = target.createPattern(image, "repeat");
    target.translate(-x, -y);
    target.fillRect(x, y, W, H);
    target.restore();
  }

  function sparse(colors, share) {
    var list = colors.slice();
    while (colors.length / list.length > share) list.push(null);
    return list;
  }

  function resize() {
    var width = svg.getBoundingClientRect().width;
    if (!width || width === sized) return;
    sized = width;
    var dpr = Math.min(window.devicePixelRatio || 1, 3);
    var height = width * box.height / box.width;
    var sideX = Math.min(width * 0.05, 20), sideY = height * 0.4;
    unit = Math.max(1, Math.round(Math.max(1, width / 460) * dpr));
    padX = Math.round(sideX * dpr);
    padY = Math.round(sideY * dpr);
    scale = width * dpr / box.width;
    W = Math.round(width * dpr) + padX * 2;
    H = Math.round(height * dpr) + padY * 2;
    [screen, ink, snow, halo].forEach(function (l) { l.canvas.width = W; l.canvas.height = H; });
    screen.canvas.style.cssText = "left:" + -padX / dpr + "px;top:" + -padY / dpr + "px;width:" + W / dpr + "px;height:" + H / dpr + "px";

    grain = tile([color.logo, color.logo, color.logo, color.white, color.white, color.brand, color.brand, color.bg]);
    specks = tile(sparse([color.logo, color.logo, color.white, color.brand], 0.3));
    holes = tile(sparse([color.white], 0.09));

    lines = layer();
    lines.canvas.width = 1;
    lines.canvas.height = unit * 3;
    lines.fillStyle = color.bg;
    lines.fillRect(0, 0, 1, unit);

    // Loose static is dense at the letters and gone before the canvas ends.
    halo.setTransform(scale, 0, 0, scale, padX, padY);
    halo.lineJoin = "round";
    halo.strokeStyle = color.white;
    for (var spread = 60; spread > 0; spread -= 6) {
      halo.globalAlpha = 0.02 + 0.2 * Math.pow(1 - spread / 60, 1.5);
      halo.lineWidth = spread;
      halo.stroke(shape);
    }
  }

  // noise: 1 is the static on load, 0 is the clean logo. Sideways tearing goes
  // first, then the loose snow, and the grain in the letters fades last.
  function draw(noise) {
    var tear = Math.max(0, (noise - 0.45) / 0.55) * 0.5;

    ink.setTransform(1, 0, 0, 1, 0, 0);
    ink.clearRect(0, 0, W, H);
    ink.setTransform(scale, 0, 0, scale, padX, padY);
    ink.fillStyle = color.logo;
    ink.fill(shape);
    ink.setTransform(1, 0, 0, 1, 0, 0);
    pour(ink, grain, "source-atop", noise * 0.75);
    pour(ink, lines.canvas, "source-atop", noise * 0.2);
    pour(ink, holes, "destination-out", noise * 0.7);

    pour(snow, specks, "copy", 1);
    snow.globalCompositeOperation = "destination-in";
    snow.drawImage(halo.canvas, 0, 0);
    snow.globalCompositeOperation = "source-over";

    screen.clearRect(0, 0, W, H);
    screen.globalAlpha = Math.pow(noise, 1.4) * 0.75;
    screen.drawImage(snow.canvas, 0, 0);

    // The picture goes up line by line, so lines can slip sideways.
    var y = 0, slip = 0, left = 0, step = unit * 2, reach = Math.min(padX, W * 0.025);
    screen.globalAlpha = 1 - tear * 0.5;
    while (y < H) {
      if (left-- <= 0) {
        left = 1 + Math.floor(Math.random() * 7);
        slip = Math.round((Math.random() - 0.5) * tear * reach * 2);
      }
      screen.drawImage(ink.canvas, 0, y, W, step, slip, y, W, step);
      y += step;
    }
    screen.globalAlpha = 1;
  }

  var playing = false;

  function play(level, length) {
    if (playing || calm.matches) return;
    var start = 0, last = 0;
    playing = true;
    tube.classList.add("live");
    requestAnimationFrame(function tick(now) {
      start = start || now;
      var left = 1 - (now - start) / length;
      if (left <= 0) {
        screen.clearRect(0, 0, W, H);
        tube.classList.remove("live");
        playing = false;
        return;
      }
      requestAnimationFrame(tick);
      if (now - last < 1000 / FPS - 2) return;
      last = now;
      resize();
      draw(level * Math.pow(left, 1.5));
    });
  }

  resize();
  if (!W) return;
  var place = tube.getBoundingClientRect();
  if (place.bottom > 0 && place.top < window.innerHeight) play(1, SETTLE);
  tube.addEventListener("pointerenter", function (event) {
    if (event.pointerType === "mouse") play(0.4, FLICKER);
  });
})();
