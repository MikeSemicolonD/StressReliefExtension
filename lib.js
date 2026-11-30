// Pure logic (no DOM access), shared by content.js and the unit tests in
// test/unit. Loaded as a content script before content.js, where it sets
// `globalThis.PhysicsLib`; in Node it's require()d.
(() => {
  // Dragging the window by its title bar happens outside the page, so no mouse
  // events arrive; content.js feeds this the window's position changes. A
  // "swing" is a run of movement in one direction, at least `shakeDistance`
  // long and averaging at least `minShakeSpeed` px/s (so slowly moving the
  // window around doesn't count), that then reverses. `requiredShakes` swings
  // along the same axis within `timeWindow` ms make a shake. `getSettings` is
  // read on every call so changes apply live.
  const REVERSAL_FRACTION = 0.5;
  // The page can't see the mouse button being released on the title bar, so
  // a rest this long (ms) is taken as letting go of the window: the next
  // drag starts counting from zero. A shake keeps the window moving, even
  // through its turns, far more often than this.
  const RELEASE_PAUSE_MS = 250;
  function createShakeDetector(getSettings) {
    // Each axis follows the window's position along it. A leg runs from one
    // turning point (`start`) to the furthest point reached since (`peak`).
    const newAxis = () => ({
      dir: 0, pos: 0, start: 0, startTime: 0, peak: 0, peakTime: 0,
      lastTravel: 0, lastMove: -Infinity, swings: []
    });
    let axes = [newAxis(), newAxis()];
    let lastMove = -Infinity;
    let cooldownUntil = -Infinity;

    // Returns whether the leg this movement ends (by reversing) is a swing,
    // or null if no leg ended. A reversal only counts once the window has
    // come back REVERSAL_FRACTION of shakeDistance from the peak: a hand
    // dragging the window twitches back a few px now and then, and each
    // twitch would otherwise cut one drag into several "swings". A swing must
    // also cover at least REVERSAL_FRACTION of the leg before it: dragging
    // the window between screens in jerks pulls it back after each burst,
    // which would otherwise make every burst a swing.
    function track(axis, d, now, s) {
      if (!d) return null;
      const prev = axis.lastMove;
      axis.lastMove = now;
      const from = axis.pos;
      axis.pos += d;
      // A long pause starts a fresh leg rather than extending a stale one.
      // The leg is timed from now, since the previous poll is stale (missing
      // its first interval, which only makes it read a little fast).
      if (axis.dir === 0 || now - prev > s.timeWindow) {
        axis.dir = Math.sign(d);
        axis.start = from;
        axis.startTime = now - prev > s.timeWindow ? now : prev;
        axis.peak = axis.pos;
        axis.peakTime = now;
        axis.lastTravel = 0;
        return null;
      }

      if ((axis.pos - axis.peak) * axis.dir > 0) {
        axis.peak = axis.pos;
        axis.peakTime = now;
        return null;
      }
      if ((axis.peak - axis.pos) * axis.dir < s.shakeDistance * REVERSAL_FRACTION) {
        return null;
      }
      // The leg ended at its peak, and the next one runs from there
      const travel = Math.abs(axis.peak - axis.start);
      const seconds = (axis.peakTime - axis.startTime) / 1000;
      const swung = travel >= s.shakeDistance && travel >= s.minShakeSpeed * seconds &&
        travel >= axis.lastTravel * REVERSAL_FRACTION;
      axis.lastTravel = travel;
      axis.dir = -axis.dir;
      axis.start = axis.peak;
      axis.startTime = axis.peakTime;
      axis.peak = axis.pos;
      axis.peakTime = now;
      return swung;
    }

    return {
      // Feed one window movement (px since the last call) at time `now` (ms).
      // Returns true when it completes a shake.
      move(dx, dy, now) {
        const s = getSettings();
        if (now - lastMove > RELEASE_PAUSE_MS) axes = [newAxis(), newAxis()];
        lastMove = now;
        let shook = false;
        [dx, dy].forEach((d, i) => {
          const axis = axes[i];
          const swung = track(axis, d, now, s);
          // Swings must be back to back: a leg that isn't one breaks the run
          if (swung === false) axis.swings = [];
          if (!swung) return;
          // Swings are counted per axis, so a drag that wanders right, down,
          // left and up doesn't add up to a shake
          axis.swings = axis.swings.filter(t => now - t <= s.timeWindow);
          axis.swings.push(now);
          // Only a new swing can complete a shake: swings left over from a
          // cooldown mustn't fire on the next small movement after it ends.
          if (axis.swings.length >= s.requiredShakes && now >= cooldownUntil) shook = true;
        });
        if (shook) for (const axis of axes) axis.swings = [];
        return shook;
      },

      // Ignore shakes until `until`, e.g. right after physics is turned off
      // so the tail of a shake doesn't turn it straight back on.
      cooldown(until) {
        cooldownUntil = until;
        for (const axis of axes) axis.swings = [];
      }
    };
  }

  // Groups measured tokens ({ rect, atom? }, in document order) into visual
  // lines: a token joins the current line if its vertical midpoint falls
  // within the line's extent. Tall atoms (floated images, block-sized
  // inline-blocks) become lines of their own without breaking the current one.
  function groupLines(tokens, lineHeight) {
    const lines = [];
    let line = null;
    for (const t of tokens) {
      const r = t.rect;
      if (t.atom && r.height > lineHeight * 2) {
        lines.push({ top: r.top, bottom: r.bottom, left: r.left, right: r.right, tokens: [t] });
        continue;
      }
      const mid = (r.top + r.bottom) / 2;
      if (line && mid >= line.top && mid <= line.bottom) {
        line.top = Math.min(line.top, r.top);
        line.bottom = Math.max(line.bottom, r.bottom);
        line.left = Math.min(line.left, r.left);
        line.right = Math.max(line.right, r.right);
        line.tokens.push(t);
      } else {
        line = { top: r.top, bottom: r.bottom, left: r.left, right: r.right, tokens: [t] };
        lines.push(line);
      }
    }
    return lines;
  }

  const MARKER_GLYPHS = { disc: '•', circle: '◦', square: '▪' };

  // Bijective base-26, like CSS alphabetic counters: 1 → a, 26 → z, 27 → aa
  function alphabetic(n, base) {
    let s = '';
    for (; n > 0; n = Math.floor((n - 1) / 26)) {
      s = String.fromCharCode(base + ((n - 1) % 26)) + s;
    }
    return s;
  }

  // The text of a list item's ::marker for `list-style-type` and 1-based
  // position `n`, including its trailing space; null for types not rebuilt.
  function markerText(type, n) {
    if (MARKER_GLYPHS[type]) return `${MARKER_GLYPHS[type]} `;
    if (type === 'decimal') return `${n}. `;
    if (n < 1) return null;
    if (type === 'lower-alpha' || type === 'lower-latin') return `${alphabetic(n, 97)}. `;
    if (type === 'upper-alpha' || type === 'upper-latin') return `${alphabetic(n, 65)}. `;
    return null;
  }

  const lib = { createShakeDetector, groupLines, markerText };
  if (typeof module !== 'undefined' && module.exports) module.exports = lib;
  else globalThis.PhysicsLib = lib;
})();
