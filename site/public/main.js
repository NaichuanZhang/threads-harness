// Plays the demos and handles the copy buttons. The page is complete without
// it: every demo rests in its final state in the HTML.
(function () {
  "use strict";

  var calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Header line once the page has scrolled.
  var top = document.querySelector("[data-top]");
  function onScroll() { top.classList.toggle("stuck", window.scrollY > 8); }
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  // Copy buttons.
  document.querySelectorAll("[data-copy], [data-copy-from]").forEach(function (button) {
    if (!navigator.clipboard) return;
    var reset;
    button.hidden = false;
    button.setAttribute("aria-live", "polite");
    button.addEventListener("click", function () {
      var source = button.dataset.copyFrom && document.getElementById(button.dataset.copyFrom);
      navigator.clipboard.writeText(source ? source.textContent.trim() : button.dataset.copy).then(
        function () { say("Copied"); },
        function () { say("Failed"); }
      );
    });
    function say(text) {
      button.textContent = text;
      clearTimeout(reset);
      reset = setTimeout(function () { button.textContent = "Copy"; }, 1800);
    }
  });

  // The star count takes the place of "Star" in the GitHub badge, if GitHub answers.
  var badge = document.querySelector("[data-stars]");
  if (window.fetch) {
    fetch("https://api.github.com/repos/NaichuanZhang/threads-harness")
      .then(function (response) { return response.json(); })
      .then(function (repo) {
        var stars = repo.stargazers_count;
        if (!(stars > 0)) return;
        var short = stars < 1000 ? String(stars) : (stars / 1000).toFixed(stars < 99950 ? 1 : 0).replace(".0", "") + "k";
        badge.querySelector("b").textContent = short;
        badge.setAttribute("aria-label", badge.getAttribute("aria-label") + ", " + short + (stars === 1 ? " star" : " stars"));
      })
      .catch(function () {});
  }

  // The film: one button over the poster, then the browser's own controls.
  document.querySelectorAll("[data-film]").forEach(function (root) {
    var video = root.querySelector("video");
    var button = root.querySelector("button");
    video.controls = false;
    button.hidden = false;
    button.addEventListener("click", function () {
      video.controls = true;
      button.hidden = true;
      video.focus({ preventScroll: true });
      // If it cannot start, the controls are there to try again.
      video.play().catch(function () {});
    });
  });

  // Demos. data-at and data-until are milliseconds from the start: an element
  // is shown from the one and hidden from the other.
  function player(root) {
    var button = root.querySelector("[data-replay]");
    var timers = [];
    var times = {};
    var cues = Array.prototype.map.call(root.querySelectorAll("[data-at], [data-until]"), function (el) {
      var cue = { el: el, at: Number(el.dataset.at || 0), until: Number(el.dataset.until || Infinity) };
      times[cue.at] = true;
      if (cue.until !== Infinity) times[cue.until] = true;
      return cue;
    });
    var stops = Object.keys(times).map(Number).sort(function (a, b) { return a - b; });

    function show(now) {
      cues.forEach(function (cue) { cue.el.classList.toggle("on", now >= cue.at && now < cue.until); });
    }
    function clear() { timers.forEach(clearTimeout); timers = []; }
    function arm() {
      clear();
      root.classList.add("playing");
      show(-1);
    }
    function finish() {
      clear();
      root.classList.remove("playing");
      button.textContent = "Replay";
    }
    function play() {
      arm();
      button.textContent = "Show all";
      stops.forEach(function (stop, i) {
        timers.push(setTimeout(function () {
          show(stop);
          if (i === stops.length - 1) timers.push(setTimeout(finish, 300));
        }, stop));
      });
    }
    button.hidden = false;
    button.addEventListener("click", function () {
      if (timers.length) finish(); else play();
    });
    return { arm: arm, play: play };
  }

  if (!calm && "IntersectionObserver" in window) {
    var players = new Map();
    var watcher = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        watcher.unobserve(entry.target);
        players.get(entry.target).play();
      });
    }, { rootMargin: "0px 0px -35% 0px" });
    document.querySelectorAll("[data-demo]").forEach(function (root) {
      var demo = player(root);
      var stage = root.querySelector(".dc");
      players.set(stage, demo);
      demo.arm();
      watcher.observe(stage);
    });
  }

  // The question demo waits for the visitor instead of playing.
  document.querySelectorAll("[data-question]").forEach(function (root) {
    var again = root.querySelector("[data-again]");
    var buttons = root.querySelector("[data-buttons]");
    var foot = root.querySelector("[data-foot]");
    var waiting = root.querySelector("[data-waiting]");
    var asking = foot.textContent;
    var choices = buttons.querySelectorAll("[data-answer]");
    again.hidden = false;
    again.classList.add("idle");

    function reply(index) {
      root.querySelectorAll("[data-reply]").forEach(function (el) {
        el.classList.toggle("on", el.dataset.reply === index);
      });
      waiting.classList.toggle("off", index !== null);
    }
    choices.forEach(function (choice) {
      choice.disabled = false;
      choice.addEventListener("click", function () {
        buttons.classList.add("off");
        foot.textContent = "✅ Answered: " + choice.textContent;
        reply(choice.dataset.answer);
        again.classList.remove("idle");
        again.focus({ preventScroll: true });
      });
    });
    again.addEventListener("click", function () {
      buttons.classList.remove("off");
      foot.textContent = asking;
      reply(null);
      again.classList.add("idle");
      choices[0].focus({ preventScroll: true });
    });
  });
})();
