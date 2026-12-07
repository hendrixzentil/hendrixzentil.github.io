/*
 * The Board Room: Triumph Group.
 * A study game laid over the Special Committee deck. Two modes: Explore and Play ("Face the Board").
 * Vanilla JS, no build step. Content comes from data/deck.js (window.TRIUMPH_DECK).
 *
 * The file has two halves:
 *   1. Engine: pure functions with no DOM access, exposed as window.BoardRoom (and module.exports
 *      under Node) so they can be tested without a browser.
 *   2. UI: everything that touches the page. It only starts when a document exists.
 */
(function (root) {
  'use strict';

  /* ================================================================== *
   * 1. Engine                                                          *
   * ================================================================== */

  var TYPES = ['recall', 'find', 'explain', 'board'];
  var WEIGHTS = { recall: 0.4, find: 0.25, explain: 0.2, board: 0.15 };
  var SECONDS = { recall: 20, find: 15, explain: 45, board: 45 };
  var LENGTHS = [10, 20, 30];
  var NEAR_PCT = 2.5;       // Explore: nearest hotspot within this % of slide width
  var FIND_PAD_PCT = 1.5;   // Play/Find: tolerance around the box, % of slide width
  var START_CONFIDENCE = 60;

  function str(v) { return v == null ? '' : String(v); }

  function toNum(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '' && isFinite(Number(v))) return Number(v);
    return null;
  }

  function numList(list) {
    if (!Array.isArray(list)) return [];
    return list.map(toNum).filter(function (n) { return n !== null; });
  }

  function isBox(b) {
    if (!Array.isArray(b) || b.length !== 4) return false;
    for (var i = 0; i < 4; i++) if (toNum(b[i]) === null) return false;
    return toNum(b[2]) > 0 && toNum(b[3]) > 0;
  }

  function escapeHtml(s) {
    var map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return str(s).replace(/[&<>"']/g, function (c) { return map[c]; });
  }

  function shuffle(list, rng) {
    var a = list.slice();
    rng = rng || Math.random;
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.min(i, Math.floor(rng() * (i + 1)));
      var t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }

  function pick(list, rng) {
    return list[Math.min(list.length - 1, Math.floor((rng || Math.random)() * list.length))];
  }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  /* ---------- Deck normalisation ---------- */

  function normalizeHotspot(h, slideNum) {
    var box = h.box.map(toNum);
    var qa = (Array.isArray(h.qa) ? h.qa : []).filter(function (x) {
      return x && str(x.q).trim();
    }).map(function (x) { return { q: str(x.q).trim(), a: str(x.a).trim() }; });
    var mask = Array.isArray(h.mask) ? h.mask.filter(isBox).map(function (b) { return b.map(toNum); }) : [];
    var valueText = str(h.value).trim();
    var prompt = str(h.prompt).trim();
    var recall = !!(valueText && prompt && mask.length);
    return {
      id: str(h.id),
      slide: slideNum,
      box: box,
      area: box[2] * box[3],
      label: str(h.label).trim() || str(h.id),
      qa: qa,
      valueText: valueText,              // any printed value, used as a distractor source
      value: recall ? valueText : '',    // only set when the hotspot can be a Recall round
      prompt: recall ? prompt : '',
      mask: recall ? mask : [],
      board: numList(h.board)
    };
  }

  function normalizeDeck(raw) {
    raw = raw && typeof raw === 'object' ? raw : {};
    var aspect = Array.isArray(raw.aspect) && toNum(raw.aspect[0]) > 0 && toNum(raw.aspect[1]) > 0
      ? [toNum(raw.aspect[0]), toNum(raw.aspect[1])] : [16, 9];
    var seenHotspot = Object.create(null);
    var seenSlide = Object.create(null);

    var slides = (Array.isArray(raw.slides) ? raw.slides : []).filter(function (s) {
      var n = s ? toNum(s.slide) : null;
      if (n === null || seenSlide[n]) return false;
      seenSlide[n] = true;
      return true;
    }).map(function (s) {
      var n = toNum(s.slide);
      var hotspots = (Array.isArray(s.hotspots) ? s.hotspots : []).filter(function (h) {
        if (!h || !h.id || !isBox(h.box) || seenHotspot[h.id]) return false;
        seenHotspot[h.id] = true;
        return true;
      }).map(function (h) { return normalizeHotspot(h, n); });
      return {
        slide: n,
        page: str(s.page).trim() || ('Slide ' + n),
        section: str(s.section).trim(),
        headline: str(s.headline).trim(),
        message: str(s.message).trim(),
        image: str(s.image).trim(),
        appendix: !!s.appendix,
        board: numList(s.board),
        hotspots: hotspots
      };
    }).sort(function (a, b) { return a.slide - b.slide; });

    var board = (Array.isArray(raw.board) ? raw.board : []).filter(function (b) {
      return b && toNum(b.n) !== null && str(b.q).trim();
    }).map(function (b) {
      return { n: toNum(b.n), q: str(b.q).trim(), a: str(b.a).trim(), page: str(b.page).trim(), slide: toNum(b.slide) };
    });

    var deck = {
      title: str(raw.title), asOf: str(raw.asOf), aspect: aspect, cover: str(raw.cover),
      slides: slides, board: board,
      bySlide: Object.create(null), hotspotById: Object.create(null), boardByN: Object.create(null),
      valuePool: [], hotspotCount: 0, recallOk: Object.create(null)
    };
    slides.forEach(function (s, i) {
      s.index = i;
      deck.bySlide[s.slide] = s;
      s.hotspots.forEach(function (h) {
        deck.hotspotById[h.id] = h;
        deck.hotspotCount++;
        if (h.valueText) deck.valuePool.push(h.valueText);
      });
    });
    board.forEach(function (b) { if (!deck.boardByN[b.n]) deck.boardByN[b.n] = b; });
    return deck;
  }

  /* Short chip label: "Page 2" -> "2", "Appendix IV" -> "IV". */
  function shortLabel(slide) {
    return str(slide.page).replace(/^page\s+/i, '').replace(/^appendix\s+/i, '') || String(slide.slide);
  }

  /* Hotspots in reading order (top to bottom, then left to right) for tab order and lists. */
  function readingOrder(hotspots) {
    return hotspots.slice().sort(function (a, b) {
      if (Math.abs(a.box[1] - b.box[1]) > 1) return a.box[1] - b.box[1];
      return a.box[0] - b.box[0];
    });
  }

  /* ---------- Values and distractors ---------- */

  var SIMPLE_RE = /^(~)?\s*(\()?\s*([-+−–])?\s*(\$)?\s*(\d{1,3}(?:,\d{3})+|\d+)?(\.\d+)?\s*(mm|bn|tn|m|b|k|x|%)?\s*(\))?$/i;
  var ORDINAL_RE = /^(\d+)(st|nd|rd|th)$/i;
  var NUM_TOKEN_RE = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+/g;
  var SCALE = { mm: 1, m: 1, bn: 1000, b: 1000, tn: 1e6, k: 0.001 };
  var FACTORS = [0.85, 1.1, 1.25, 0.75, 1.2, 0.9, 1.35, 0.65, 1.5, 0.5, 1.75, 2];
  var parseCache = Object.create(null);

  function isYear(n, decimals, commas) {
    return decimals === 0 && !commas && n >= 1900 && n <= 2100 && Math.floor(n) === n;
  }

  function ordinal(n) {
    var t = n % 100, u = n % 10;
    return n + (t >= 11 && t <= 13 ? 'th' : u === 1 ? 'st' : u === 2 ? 'nd' : u === 3 ? 'rd' : 'th');
  }

  /*
   * A single quantity: "$2,259mm", "14.7x", "(2%)", "+45%", "~$1,200mm", "$18.00", "80th".
   * cat decides which values may stand in for each other; style (prefix and decimals) is only a
   * preference, so "17%" is offered "15%" before "13.4%".
   */
  function parseSimple(text) {
    var o = ORDINAL_RE.exec(text);
    if (o) {
      var on = Number(o[1]);
      return { kind: 'simple', text: text, cat: 'ordinal', display: on, num: on, decimals: 0, style: 'ord' };
    }
    var m = SIMPLE_RE.exec(text);
    if (!m || (!m[5] && !m[6])) return null;
    if (!!m[2] !== !!m[8]) return null;
    var sign = m[3] || '';
    if (m[2] && sign) return null;
    var suffix = (m[7] || '').toLowerCase();
    var magnitude = Number((m[5] || '0').replace(/,/g, '') + (m[6] || ''));
    var decimals = m[6] ? m[6].length - 1 : 0;
    var commas = !!(m[5] && m[5].indexOf(',') >= 0);
    var negative = !!m[2] || (sign !== '' && sign !== '+');
    var display = negative ? -magnitude : magnitude;
    var cat;
    if (suffix === 'x') cat = 'multiple';
    else if (suffix === '%') cat = 'percent';
    else if (SCALE[suffix]) cat = m[4] ? 'money-scaled' : 'count-scaled';
    else if (m[4]) cat = 'money';
    else cat = isYear(display, decimals, commas) && !sign && !m[1] ? 'year' : 'number';
    return {
      kind: 'simple', text: text, cat: cat, display: display, num: display * (SCALE[suffix] || 1),
      decimals: decimals, commas: commas, dollar: !!m[4], suffix: m[7] || '', paren: !!m[2],
      minus: negative && sign ? sign : '-', plus: sign === '+', tilde: !!m[1],
      style: (m[1] ? '~' : '') + (sign === '+' ? '+' : '') + decimals
    };
  }

  function parseComplex(text) {
    var tokens = text.match(NUM_TOKEN_RE);
    if (!tokens) return null;
    var hasYear = tokens.some(function (t) {
      return t.indexOf(',') < 0 && t.indexOf('.') < 0 && isYear(Number(t), 0, false);
    });
    return {
      kind: 'complex', text: text,
      cat: 'shape:' + text.toLowerCase().replace(NUM_TOKEN_RE, '#').replace(/\s+/g, ' '),
      num: Number(tokens[0].replace(/,/g, '')),
      // Numbers glued to letters (FY2025, Q3) are labels, not quantities, so they are not scaled.
      scalable: !hasYear && !/[A-Za-z]\d/.test(text)
    };
  }

  function parseValue(text) {
    text = str(text).trim();
    if (!text) return null;
    if (!(text in parseCache)) parseCache[text] = parseSimple(text) || parseComplex(text);
    return parseCache[text];
  }

  function addCommas(s) {
    var parts = s.split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return parts.join('.');
  }

  function formatSimple(p, d) {
    if (p.cat === 'ordinal') return ordinal(Math.max(1, Math.round(d)));
    var a = Math.abs(d);
    var body = a.toFixed(p.decimals);
    var isZero = Number(body) === 0;
    if (p.commas || (a >= 1000 && p.cat !== 'number' && p.cat !== 'year')) body = addCommas(body);
    body = (p.dollar ? '$' : '') + body + p.suffix;
    if (d < 0 && !isZero) body = p.paren ? '(' + body + ')' : p.minus + body;
    else if (p.plus) body = '+' + body;
    return (p.tilde ? '~' : '') + body;
  }

  function scaleText(text, f) {
    return text.replace(NUM_TOKEN_RE, function (tok) {
      var dot = tok.indexOf('.');
      var decimals = dot >= 0 ? tok.length - dot - 1 : 0;
      var v = Number(tok.replace(/,/g, '')) * f;
      var s = v.toFixed(decimals);
      if (tok.charAt(0) === '.') s = s.replace(/^0\./, '.');
      return tok.indexOf(',') >= 0 || v >= 10000 ? addCommas(s) : s;
    });
  }

  /* Plausible fake values in the answer's own format, best first. */
  function generatedValues(p) {
    var out = [];
    if (!p) return out;
    if (p.kind === 'complex') {
      if (p.scalable) FACTORS.forEach(function (f) { out.push(scaleText(p.text, f)); });
      return out;
    }
    if (p.cat === 'year') {
      [1, -1, 2, -2, 3, -3, 5, -5].forEach(function (k) { out.push(formatSimple(p, p.display + k)); });
      return out;
    }
    if (p.cat === 'ordinal') {
      [5, -5, 10, -10, 15, -15, 3, -3, 20, -20].forEach(function (k) {
        var v = p.display + k;
        if (v >= 1 && (p.display > 100 || v <= 99)) out.push(formatSimple(p, v));
      });
      return out;
    }
    FACTORS.forEach(function (f) { out.push(formatSimple(p, p.display * f)); });
    var unit = Math.pow(10, -p.decimals);
    for (var k = 1; k <= 30; k++) {
      out.push(formatSimple(p, p.display + k * unit));
      out.push(formatSimple(p, p.display - k * unit));
    }
    return out;
  }

  function normText(t) { return str(t).toLowerCase().replace(/\s+/g, '').replace(/[\u2212\u2013]/g, '-'); }

  function sameNumber(a, b) { return Math.abs(a - b) <= 1e-9 + 1e-6 * Math.max(Math.abs(a), Math.abs(b)); }

  function numericDistance(a, b) {
    if (a !== 0 && b !== 0 && (a > 0) === (b > 0)) return Math.abs(Math.log(Math.abs(b) / Math.abs(a)));
    return 10 + Math.abs(a - b) / (Math.abs(a) + 1);
  }

  /*
   * Four choices for a Recall round: the answer plus three distractors of the same format.
   * Real values from elsewhere in the deck come first (the closest few, shuffled for variety),
   * then generated ones. Returns null when three distinct distractors cannot be found.
   */
  function buildChoices(answerText, pool, rng) {
    var p = parseValue(answerText);
    if (!p) return null;
    var answerKey = normText(answerText);
    var taken = Object.create(null);
    taken[answerKey] = true;
    var chosen = [];

    function accept(q, text) {
      if (!q || q.cat !== p.cat || taken[normText(text)]) return false;
      if (q.kind === 'simple') {
        if (sameNumber(q.num, p.num)) return false;
        // A near twin (2,259 against 2,260) is confusing, not hard.
        if (p.cat !== 'year' && p.cat !== 'ordinal' && p.num !== 0 &&
            Math.abs(q.num - p.num) < 0.012 * Math.abs(p.num)) return false;
        for (var i = 0; i < chosen.length; i++) if (sameNumber(q.num, chosen[i].num)) return false;
      }
      chosen.push(q);
      taken[normText(text)] = true;
      return true;
    }

    // A real value may stand in only if it is written the same way as the answer (sign, brackets,
    // "~", "$", unit and decimals); otherwise the odd one out gives the answer away.
    function look(q) {
      if (q.kind !== 'simple') return q.cat;
      var sign = q.paren ? 'paren' : q.display < 0 ? 'minus' : q.plus ? 'plus' : 'none';
      return [q.cat, q.tilde ? '~' : '', sign, q.dollar ? '$' : '', String(q.suffix || '').toLowerCase(), q.decimals].join('|');
    }
    var wanted = look(p);
    var seen = Object.create(null);
    var candidates = [];
    (pool || []).forEach(function (t) {
      var k = normText(t);
      if (seen[k] || k === answerKey) return;
      seen[k] = true;
      var q = parseValue(t);
      if (q && q.cat === p.cat && look(q) === wanted) {
        candidates.push({ text: q.text, q: q, d: numericDistance(p.num, q.num), same: true });
      }
    });
    candidates.sort(function (a, b) { return (b.same - a.same) || (a.d - b.d); });
    // Shuffle the closest few same-style values for variety; the rest stay in order as fallbacks.
    var head = Math.min(4, candidates.filter(function (c) { return c.same; }).length);
    var ordered = shuffle(candidates.slice(0, head), rng).concat(candidates.slice(head));
    for (var i = 0; i < ordered.length && chosen.length < 3; i++) accept(ordered[i].q, ordered[i].text);

    var generated = generatedValues(p);
    for (var j = 0; j < generated.length && chosen.length < 3; j++) {
      var q = parseValue(generated[j]);
      if (!q) continue;
      if (p.num > 0 && q.num <= 0) continue;
      if (p.num < 0 && q.num >= 0) continue;
      accept(q, q.text);
    }
    if (chosen.length < 3) return null;
    var texts = shuffle([parseValue(answerText).text].concat(chosen.map(function (q) { return q.text; })), rng);
    return { choices: texts, answer: texts.indexOf(p.text) };
  }

  /* ---------- Hit testing (all in slide percent) ---------- */

  function aspectRatio(deck) {
    var a = deck && deck.aspect ? deck.aspect : [16, 9];
    return a[0] / a[1];
  }

  function inBox(box, x, y, padX, padY) {
    padX = padX || 0; padY = padY || 0;
    return x >= box[0] - padX && x <= box[0] + box[2] + padX &&
           y >= box[1] - padY && y <= box[1] + box[3] + padY;
  }

  /* The smallest hotspot containing the point, so a cell wins over the row it sits in. */
  function hitTest(hotspots, x, y) {
    var best = null;
    (hotspots || []).forEach(function (h) {
      if (inBox(h.box, x, y) && (!best || h.box[2] * h.box[3] < best.box[2] * best.box[3])) best = h;
    });
    return best;
  }

  /* Distance from the point to the box edge, in % of slide width (y is converted with the aspect). */
  function edgeDistance(box, x, y, ratio) {
    var dx = Math.max(box[0] - x, 0, x - (box[0] + box[2]));
    var dy = Math.max(box[1] - y, 0, y - (box[1] + box[3]));
    return Math.sqrt(dx * dx + Math.pow(dy / (ratio || 16 / 9), 2));
  }

  function nearestHotspot(hotspots, x, y, maxPct, ratio) {
    var limit = maxPct == null ? NEAR_PCT : maxPct;
    var best = null, bestD = Infinity;
    (hotspots || []).forEach(function (h) {
      var d = edgeDistance(h.box, x, y, ratio);
      if (d < bestD - 1e-9 || (Math.abs(d - bestD) <= 1e-9 && best && h.area < best.area)) { best = h; bestD = d; }
    });
    return best && bestD <= limit ? best : null;
  }

  function resolveClick(hotspots, x, y, ratio) {
    var hit = hitTest(hotspots, x, y);
    if (hit) return { hotspot: hit, how: 'hit' };
    var near = nearestHotspot(hotspots, x, y, NEAR_PCT, ratio);
    return near ? { hotspot: near, how: 'near' } : null;
  }

  function findHit(box, x, y, ratio) {
    if (x == null || y == null) return false;
    return inBox(box, x, y, FIND_PAD_PCT, FIND_PAD_PCT * (ratio || 16 / 9));
  }

  /* ---------- Deep links ---------- */

  function parseHash(hash) {
    var h = str(hash).replace(/^#\/?/, '');
    var parts = h.split('/');
    var mode = (parts[0] || '').toLowerCase();
    var arg = parts.slice(1).join('/');
    try { arg = decodeURIComponent(arg); } catch (e) { /* keep raw */ }
    arg = arg.trim();
    if (mode === 'explore') {
      if (/^\d+$/.test(arg)) return { mode: 'explore', slide: Number(arg), hotspot: null };
      if (arg) {
        var m = /^s(\d+)-/i.exec(arg);
        return { mode: 'explore', slide: m ? Number(m[1]) : null, hotspot: arg };
      }
      return { mode: 'explore', slide: null, hotspot: null };
    }
    if (mode === 'play') return { mode: 'play', slide: /^\d+$/.test(arg) ? Number(arg) : null };
    return { mode: 'home' };
  }

  /* Turns a parsed link into a slide index and (optionally) a hotspot id that exist in the deck. */
  function resolveLink(deck, link) {
    var out = { slideIndex: 0, hotspotId: null };
    if (!deck || !deck.slides.length || !link) return out;
    var h = link.hotspot ? deck.hotspotById[link.hotspot] : null;
    if (h) {
      out.slideIndex = deck.bySlide[h.slide].index;
      out.hotspotId = h.id;
      return out;
    }
    if (link.slide != null && deck.bySlide[link.slide]) out.slideIndex = deck.bySlide[link.slide].index;
    return out;
  }

  /* ---------- Scopes and material ---------- */

  function scopeSlides(deck, scope) {
    scope = str(scope);
    if (scope === 'main') return deck.slides.filter(function (s) { return !s.appendix; });
    if (scope === 'appendix') return deck.slides.filter(function (s) { return s.appendix; });
    var m = /^page:(\d+)$/.exec(scope);
    if (m) return deck.bySlide[Number(m[1])] ? [deck.bySlide[Number(m[1])]] : [];
    return deck.slides.slice();
  }

  function scopeLabel(deck, scope) {
    scope = str(scope);
    if (scope === 'main') return 'Main pages';
    if (scope === 'appendix') return 'Appendix';
    var m = /^page:(\d+)$/.exec(scope);
    if (m) {
      var s = deck.bySlide[Number(m[1])];
      return s ? s.page + (s.section ? ': ' + s.section : '') : 'This page';
    }
    return 'Everything';
  }

  function recallOk(deck, h) {
    if (!h.value) return false;
    if (!(h.id in deck.recallOk)) {
      deck.recallOk[h.id] = !!buildChoices(h.value, deck.valuePool, function () { return 0.5; });
    }
    return deck.recallOk[h.id];
  }

  function material(deck, scope) {
    var slides = scopeSlides(deck, scope);
    var nums = Object.create(null);
    var boardNs = Object.create(null);
    var hotspots = [];
    slides.forEach(function (s) {
      nums[s.slide] = true;
      s.board.forEach(function (n) { boardNs[n] = true; });
      hotspots.push.apply(hotspots, s.hotspots);
    });
    var labelCount = Object.create(null);
    hotspots.forEach(function (h) {
      var k = h.slide + '|' + h.label.toLowerCase();
      labelCount[k] = (labelCount[k] || 0) + 1;
    });
    return {
      slides: slides,
      recall: hotspots.filter(function (h) { return recallOk(deck, h); }),
      find: hotspots.filter(function (h) { return labelCount[h.slide + '|' + h.label.toLowerCase()] === 1; }),
      explain: hotspots.filter(function (h) { return h.qa.length > 0; }),
      board: deck.board.filter(function (b) {
        return str(scope) === 'all' || nums[b.slide] || boardNs[b.n];
      })
    };
  }

  /* Every (round type, item) pair can be played once per run, so this is the longest possible run. */
  function capacity(deck, scope) {
    var m = material(deck, scope);
    return TYPES.reduce(function (sum, t) { return sum + m[t].length; }, 0);
  }

  function makeRound(deck, type, ref, rng) {
    var r = { type: type, seconds: SECONDS[type], slide: null, hotspotId: null, boardN: null };
    if (type === 'board') {
      r.key = 'b:' + ref.n;
      r.boardN = ref.n;
      r.slide = ref.slide != null && deck.bySlide[ref.slide] ? ref.slide : null;
      return r;
    }
    r.key = 'h:' + ref.id;
    r.hotspotId = ref.id;
    r.slide = ref.slide;
    if (type === 'recall') {
      var c = buildChoices(ref.value, deck.valuePool, rng);
      r.choices = c.choices;
      r.answer = c.answer;
    }
    if (type === 'explain') {
      // Favour the first question: it is always the derivation one.
      r.qIndex = ref.qa.length < 2 || rng() < 0.65 ? 0 : 1 + Math.min(ref.qa.length - 2, Math.floor(rng() * (ref.qa.length - 1)));
    }
    return r;
  }

  /*
   * Builds a run. Types are mixed by smooth weighted round robin: each round goes to the type
   * furthest behind its target share that still has material. The first pass never repeats a
   * hotspot or Board question; if that runs dry, a second pass allows an item again under a
   * different round type. If even that runs dry, the run is shortened.
   */
  function buildRun(deck, opts) {
    opts = opts || {};
    var rng = opts.rng || Math.random;
    var requested = Math.max(1, Math.floor(toNum(opts.length) || 10));
    var scope = str(opts.scope || 'all');
    var m = material(deck, scope);
    var pools = {};
    TYPES.forEach(function (t) {
      pools[t] = m[t].map(function (ref) {
        return { ref: ref, key: t === 'board' ? 'b:' + ref.n : 'h:' + ref.id };
      });
    });
    var types = TYPES.filter(function (t) { return pools[t].length; });
    var totalW = types.reduce(function (s, t) { return s + WEIGHTS[t]; }, 0);
    var counts = { recall: 0, find: 0, explain: 0, board: 0 };
    var usedKey = Object.create(null);
    var usedPair = Object.create(null);
    var rounds = [];

    for (var pass = 0; pass < 2 && rounds.length < requested; pass++) {
      while (rounds.length < requested) {
        var n = rounds.length + 1;
        var order = types.slice().sort(function (a, b) {
          return (WEIGHTS[b] / totalW * n - counts[b]) - (WEIGHTS[a] / totalW * n - counts[a]);
        });
        var chosen = null, chosenType = null;
        for (var i = 0; i < order.length && !chosen; i++) {
          var t = order[i];
          var avail = pools[t].filter(function (it) {
            return pass === 0 ? !usedKey[it.key] : !usedPair[t + '|' + it.key];
          });
          if (avail.length) { chosen = pick(avail, rng); chosenType = t; }
        }
        if (!chosen) break;
        usedKey[chosen.key] = true;
        usedPair[chosenType + '|' + chosen.key] = true;
        counts[chosenType]++;
        rounds.push(makeRound(deck, chosenType, chosen.ref, rng));
      }
    }

    rounds = spreadRepeats(shuffle(rounds, rng));
    var shortBy = Math.max(0, requested - rounds.length);
    return {
      scope: scope, requested: requested, rounds: rounds, shortBy: shortBy, counts: counts,
      note: !rounds.length ? 'There is nothing to play in this scope yet.'
        : shortBy ? 'This scope only has material for ' + rounds.length + ' rounds, so the run is ' + rounds.length + ' rounds long.' : ''
    };
  }

  /* After shuffling, keep the same item from appearing in two consecutive rounds where possible. */
  function spreadRepeats(rounds) {
    for (var i = 1; i < rounds.length; i++) {
      if (rounds[i].key !== rounds[i - 1].key) continue;
      for (var j = 0; j < rounds.length; j++) {
        if (j === i || j === i - 1) continue;
        var prevOk = j === 0 || rounds[j - 1].key !== rounds[i].key || j - 1 === i;
        var nextOk = j === rounds.length - 1 || rounds[j + 1].key !== rounds[i].key || j + 1 === i;
        var fitsAtI = rounds[j].key !== rounds[i - 1].key && (i + 1 >= rounds.length || rounds[j].key !== rounds[i + 1].key);
        if (prevOk && nextOk && fitsAtI) { var t = rounds[i]; rounds[i] = rounds[j]; rounds[j] = t; break; }
      }
    }
    return rounds;
  }

  /* ---------- Scoring ---------- */

  function multiplier(streak) { return streak >= 6 ? 2 : streak >= 3 ? 1.5 : 1; }

  function timeBonus(type, timeFrac) {
    return type === 'recall' || type === 'find' ? Math.round(50 * clamp(toNum(timeFrac) || 0, 0, 1)) : 0;
  }

  /* streak is the streak including this answer. */
  function scoreAnswer(type, correct, timeFrac, streak) {
    if (!correct) return 0;
    return Math.round((100 + timeBonus(type, timeFrac)) * multiplier(streak));
  }

  function nextConfidence(conf, correct, streak) {
    return clamp(conf + (correct ? 5 + Math.min(streak || 0, 5) : -10), 0, 100);
  }

  function verdict(conf) {
    if (conf >= 80) return { tone: 'win', title: 'The Board approves your recommendation', line: 'Decline $18.00, launch the process. You had every number ready.' };
    if (conf >= 60) return { tone: 'ok', title: 'The Board leans your way', line: 'A few follow-ups before the vote. Review the misses below.' };
    if (conf >= 35) return { tone: 'meh', title: 'The Board wants another meeting', line: 'The story holds, but too many numbers went unexplained.' };
    return { tone: 'lose', title: 'The Board sends you back to the model', line: 'Spend some time in Explore, then face them again.' };
  }

  function bestKey(scope, length) { return str(scope) + '|' + length; }

  var Engine = {
    TYPES: TYPES, WEIGHTS: WEIGHTS, SECONDS: SECONDS, LENGTHS: LENGTHS, START_CONFIDENCE: START_CONFIDENCE,
    NEAR_PCT: NEAR_PCT, FIND_PAD_PCT: FIND_PAD_PCT,
    normalizeDeck: normalizeDeck, shortLabel: shortLabel, readingOrder: readingOrder,
    parseValue: parseValue, formatSimple: formatSimple, generatedValues: generatedValues, buildChoices: buildChoices,
    shuffle: shuffle, escapeHtml: escapeHtml, aspectRatio: aspectRatio,
    hitTest: hitTest, nearestHotspot: nearestHotspot, resolveClick: resolveClick, findHit: findHit, edgeDistance: edgeDistance,
    parseHash: parseHash, resolveLink: resolveLink,
    scopeSlides: scopeSlides, scopeLabel: scopeLabel, material: material, capacity: capacity, buildRun: buildRun,
    multiplier: multiplier, timeBonus: timeBonus, scoreAnswer: scoreAnswer, nextConfidence: nextConfidence,
    verdict: verdict, bestKey: bestKey
  };
  root.BoardRoom = Engine;
  if (typeof module !== 'undefined' && module.exports) module.exports = Engine;

  if (typeof document === 'undefined') return;

  /* ================================================================== *
   * 2. UI                                                              *
   * ================================================================== */

  var STORE_KEY = 'boardroom.triumph.v1';
  var TYPE_NAMES = { recall: 'Recall', find: 'Find', explain: 'Explain', board: 'Board question' };
  var DIRECTORS = ['Chair of the Special Committee', 'Independent director', 'Audit Committee chair', 'Lead independent director', 'Director'];

  var state = {
    deck: null,
    ratio: 16 / 9,
    screen: null,
    lastInput: 'pointer',
    explored: Object.create(null),
    best: {},
    explore: { index: 0, selected: null, hover: null, showAll: false, zoom: false, buttons: {} },
    play: null
  };
  var ui = {};
  var preloaded = Object.create(null);
  var reduceMotion = false;

  function freshPlay(prev) {
    return {
      phase: 'setup', scope: prev ? prev.scope : 'main', length: prev ? prev.length : 10,
      run: null, i: -1, score: 0, streak: 0, bestStreak: 0, correct: 0, answeredCount: 0,
      confidence: START_CONFIDENCE, misses: [], rs: null, timer: null, results: null, zoom: prev ? prev.zoom : false
    };
  }

  /* ---------- Small DOM helpers ---------- */

  function $(id) { return document.getElementById(id); }

  /* el('button', {class: 'x', text: 'Hi', on: {click: fn}}, [children]). Text always goes in as text. */
  function el(tag, props, kids) {
    var n = document.createElement(tag);
    if (props) Object.keys(props).forEach(function (k) {
      var v = props[k];
      if (v == null || v === false) return;
      if (k === 'text') n.textContent = v;
      else if (k === 'class') n.className = v;
      else if (k === 'on') Object.keys(v).forEach(function (ev) { n.addEventListener(ev, v[ev]); });
      else n.setAttribute(k, v === true ? '' : v);
    });
    append(n, kids);
    return n;
  }

  function append(n, kids) {
    if (kids == null) return n;
    (Array.isArray(kids) ? kids : [kids]).forEach(function (k) {
      if (k == null || k === false) return;
      n.appendChild(typeof k === 'string' || typeof k === 'number' ? document.createTextNode(String(k)) : k);
    });
    return n;
  }

  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); return n; }

  function place(node, box) {
    node.style.left = box[0] + '%';
    node.style.top = box[1] + '%';
    node.style.width = box[2] + '%';
    node.style.height = box[3] + '%';
  }

  function fmtInt(n) { return Math.round(n).toLocaleString('en-US'); }

  function announce(text) {
    if (!ui.live) return;
    ui.live.textContent = '';
    setTimeout(function () { ui.live.textContent = text; }, 30);
  }

  function toast(text) {
    if (!ui.toast) return;
    ui.toast.textContent = text;
    ui.toast.classList.add('show');
    clearTimeout(toast.t);
    toast.t = setTimeout(function () { ui.toast.classList.remove('show'); }, 4200);
  }

  /* Navigate by hash; re-route by hand when the hash would not change (no hashchange event). */
  function go(hash) {
    var cur = location.hash === '#' ? '' : location.hash;
    if (cur === hash) route(); else location.hash = hash;
  }

  function setHashSilently(hash) {
    try { history.replaceState(null, '', hash); } catch (e) { /* file:// in some browsers */ }
  }

  function isTypingTarget(t) {
    if (!t || !t.tagName) return false;
    var tag = t.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable;
  }

  /* A control that handles Enter / Space itself (except hotspots, which we manage). */
  function isOwnControl(t) {
    if (!t || !t.tagName) return false;
    if (t.classList && t.classList.contains('hs')) return false;
    var tag = t.tagName.toLowerCase();
    return tag === 'button' || tag === 'a' || tag === 'summary' || isTypingTarget(t);
  }

  /* ---------- Storage ---------- */

  function loadStore() {
    try {
      var d = JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {};
      (Array.isArray(d.explored) ? d.explored : []).forEach(function (id) { state.explored[String(id)] = true; });
      state.best = d.best && typeof d.best === 'object' ? d.best : {};
      state.explore.showAll = !!d.showAll;
    } catch (e) { /* storage unavailable or corrupt: start fresh */ }
  }

  function saveStore() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        explored: Object.keys(state.explored), best: state.best, showAll: state.explore.showAll
      }));
    } catch (e) { /* private mode or full: the game still works */ }
  }

  function exploredCount(hotspots) {
    return hotspots.reduce(function (n, h) { return n + (state.explored[h.id] ? 1 : 0); }, 0);
  }

  /* ---------- Slide views (shared by Explore and Play) ---------- */

  function makeSlideView(host) {
    var view = {
      root: el('div', { class: 'slide' }),
      img: el('img', { alt: '', draggable: 'false', decoding: 'async' }),
      spot: el('div', { class: 'spot', 'aria-hidden': 'true', hidden: true }),
      layer: el('div', { class: 'hs-layer' }),
      fx: el('div', { class: 'fx-layer', 'aria-hidden': 'true' }),
      missing: el('div', { class: 'img-missing-note', 'aria-hidden': 'true', text: 'Slide image unavailable' })
    };
    view.img.addEventListener('load', function () { view.root.classList.remove('img-missing'); });
    view.img.addEventListener('error', function () { view.root.classList.add('img-missing'); });
    append(view.root, [view.img, view.missing, view.spot, view.layer, view.fx]);
    host.appendChild(view.root);
    return view;
  }

  function setSlideImage(view, slide, fallback) {
    var src = slide && slide.image ? slide.image : (fallback || '');
    view.img.alt = slide ? slide.page + ': ' + (slide.headline || slide.section) : '';
    if (!src) {
      view.img.removeAttribute('src');
      view.root.classList.add('img-missing');
      return;
    }
    if (view.img.getAttribute('src') !== src) {
      view.root.classList.remove('img-missing');
      view.img.src = src;
    }
  }

  function setSpot(view, box) {
    if (!box) {
      view.spot.hidden = true;
      view.root.classList.remove('has-spot');
      return;
    }
    place(view.spot, box);
    view.spot.hidden = false;
    view.root.classList.add('has-spot');
  }

  function pointFromEvent(view, ev) {
    var r = view.root.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return { x: (ev.clientX - r.left) / r.width * 100, y: (ev.clientY - r.top) / r.height * 100 };
  }

  function preloadAround(index) {
    [index - 1, index + 1].forEach(function (i) {
      var s = state.deck.slides[i];
      if (s && s.image && !preloaded[s.image]) {
        preloaded[s.image] = new Image();
        preloaded[s.image].src = s.image;
      }
    });
  }

  function preloadSlideNum(num) {
    var s = num != null ? state.deck.bySlide[num] : null;
    if (s && s.image && !preloaded[s.image]) {
      preloaded[s.image] = new Image();
      preloaded[s.image].src = s.image;
    }
  }

  function setZoom(stage, button, on) {
    stage.classList.toggle('zoomed', on);
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  function boardList(nums, title) {
    var items = nums.map(function (n) { return state.deck.boardByN[n]; }).filter(Boolean);
    if (!items.length) return null;
    return el('section', { class: 'board-list' }, [
      el('h3', { class: 'panel-h3', text: title }),
      el('div', null, items.map(function (b) {
        return el('details', { class: 'bq' }, [
          el('summary', null, [el('span', { class: 'bq-n', text: 'Q' + b.n }), el('span', { class: 'bq-q', text: b.q })]),
          el('div', { class: 'bq-a', text: b.a || 'No answer written yet.' })
        ]);
      }))
    ]);
  }

  function kickerFor(slide) {
    if (!slide) return el('p', { class: 'kicker', text: 'Board question' });
    return el('p', { class: 'kicker' }, [
      el('span', { text: slide.page }),
      slide.section ? el('span', { class: 'kicker-sep', text: slide.section }) : null
    ]);
  }

  /* ---------- Screens and routing ---------- */

  function show(name) {
    ['home', 'explore', 'play'].forEach(function (n) { ui.screens[n].hidden = n !== name; });
    var changed = state.screen !== name;
    state.screen = name;
    document.body.setAttribute('data-screen', name);
    if (name !== 'play') stopTimer();
    return changed;
  }

  function route() {
    var link = Engine.parseHash(location.hash);
    if (link.mode === 'explore') {
      if (state.play && state.play.phase === 'round') abandonRun();
      var r = Engine.resolveLink(state.deck, link);
      openExplore(r.slideIndex, r.hotspotId);
    } else if (link.mode === 'play') {
      openPlay(link.slide);
    } else {
      if (state.play && state.play.phase === 'round') abandonRun();
      renderHome();
      if (show('home')) focusQuietly(ui.homeTitle);
      document.title = 'The Board Room: Triumph Group | Hendrix Zentil';
    }
  }

  function focusQuietly(node) {
    if (!node) return;
    try { node.focus({ preventScroll: true }); } catch (e) { node.focus(); }
  }

  /* ---------- Home ---------- */

  function renderHome() {
    var deck = state.deck;
    var explored = deck.slides.reduce(function (n, s) { return n + exploredCount(s.hotspots); }, 0);
    var bestScore = 0, bestLabel = '';
    Object.keys(state.best).forEach(function (k) {
      var v = toNum(state.best[k]) || 0;
      if (v > bestScore) {
        bestScore = v;
        var parts = k.split('|');
        bestLabel = Engine.scopeLabel(deck, parts[0]) + ', ' + parts[1] + ' rounds';
      }
    });
    clear(ui.homeStats);
    if (explored > 0) {
      append(ui.homeStats, el('span', { class: 'stat' }, [
        el('strong', { text: explored + ' of ' + deck.hotspotCount }), ' features explored'
      ]));
    }
    if (bestScore > 0) {
      append(ui.homeStats, el('span', { class: 'stat' }, [
        'Best score ', el('strong', { text: fmtInt(bestScore) }), ' (' + bestLabel + ')'
      ]));
    }
    ui.homeStats.hidden = !ui.homeStats.firstChild;
  }

  /* ---------- Explore ---------- */

  function exSlide() { return state.deck.slides[state.explore.index] || null; }

  function openExplore(index, hotspotId) {
    var entering = show('explore');
    var deck = state.deck;
    if (!deck.slides.length) {
      clear(ui.exPanel).appendChild(el('p', { class: 'muted', text: 'The deck has no pages yet.' }));
      return;
    }
    var newIndex = clamp(index || 0, 0, deck.slides.length - 1);
    if (newIndex !== state.explore.index || !ui.exView.img.getAttribute('src') || entering) {
      state.explore.index = newIndex;
      renderExploreSlide();
    }
    selectHotspot(hotspotId || null);
    if (entering) focusQuietly(ui.exTitle);
  }

  function goSlide(index) {
    var n = state.deck.slides.length;
    if (!n || index < 0 || index >= n || index === state.explore.index) return;
    state.explore.index = index;
    renderExploreSlide();
    selectHotspot(null);
  }

  function renderExploreSlide() {
    var s = exSlide();
    var ex = state.explore;
    var v = ui.exView;
    setSlideImage(v, s);
    clear(v.layer);
    ex.buttons = {};
    ex.selected = null;
    ex.hover = null;
    Engine.readingOrder(s.hotspots).forEach(function (h) {
      var b = el('button', {
        type: 'button', class: 'hs' + (state.explored[h.id] ? ' explored' : ''),
        'aria-label': h.label, 'data-id': h.id, 'aria-controls': 'ex-panel'
      });
      place(b, h.box);
      v.layer.appendChild(b);
      ex.buttons[h.id] = b;
    });
    setSpot(v, null);
    v.root.classList.toggle('show-all', ex.showAll);
    ui.exPrev.disabled = s.index === 0;
    ui.exNext.disabled = s.index === state.deck.slides.length - 1;
    ui.exPlay.disabled = Engine.capacity(state.deck, 'page:' + s.slide) === 0;
    updateChips();
    centerActiveChip();
    preloadAround(s.index);
    document.title = s.page + ' | Explore | The Board Room';
  }

  function renderChips() {
    clear(ui.exChips);
    var lastAppendix = null;
    state.deck.slides.forEach(function (s, i) {
      if (lastAppendix === false && s.appendix) {
        ui.exChips.appendChild(el('span', { class: 'chip-sep', 'aria-hidden': 'true', text: 'App.' }));
      }
      lastAppendix = s.appendix;
      var name = s.page + (s.section ? ' ' + s.section : '');
      ui.exChips.appendChild(el('button', {
        type: 'button', class: 'chip' + (s.appendix ? ' chip-app' : ''), 'data-index': String(i),
        'aria-label': name, title: name, text: Engine.shortLabel(s),
        on: { click: function () { goSlide(i); } }
      }));
    });
  }

  function updateChips() {
    var cur = state.explore.index;
    Array.prototype.forEach.call(ui.exChips.querySelectorAll('.chip'), function (c) {
      var i = Number(c.getAttribute('data-index'));
      var s = state.deck.slides[i];
      if (i === cur) c.setAttribute('aria-current', 'page'); else c.removeAttribute('aria-current');
      c.classList.toggle('done', s.hotspots.length > 0 && exploredCount(s.hotspots) === s.hotspots.length);
    });
  }

  /* Scrolls the chip strip itself (never the page) so the current page's chip is in view. */
  function centerActiveChip() {
    var active = ui.exChips.querySelector('.chip[aria-current]');
    if (!active || ui.exChips.scrollWidth <= ui.exChips.clientWidth) return;
    ui.exChips.scrollLeft = active.offsetLeft - (ui.exChips.clientWidth - active.offsetWidth) / 2;
  }

  function updateExploreHeader() {
    var s = exSlide();
    ui.exTitle.textContent = s.page + (s.section ? ' \u00b7 ' + s.section : '');
    var total = s.hotspots.length;
    var done = exploredCount(s.hotspots);
    ui.exProgress.textContent = total ? done + ' of ' + total + ' explored' : 'No features on this page yet';
    ui.exProgressBar.style.transform = 'scaleX(' + (total ? done / total : 0) + ')';
  }

  function selectHotspot(id, focusPanel) {
    var ex = state.explore;
    var s = exSlide();
    var h = id ? state.deck.hotspotById[id] : null;
    if (h && h.slide !== s.slide) h = null;
    if (ex.selected && ex.buttons[ex.selected]) {
      ex.buttons[ex.selected].classList.remove('selected');
      ex.buttons[ex.selected].removeAttribute('aria-pressed');
    }
    ex.selected = h ? h.id : null;
    if (h) {
      var b = ex.buttons[h.id];
      if (b) { b.classList.add('selected', 'explored'); b.setAttribute('aria-pressed', 'true'); }
      if (!state.explored[h.id]) { state.explored[h.id] = true; saveStore(); }
      setSpot(ui.exView, h.box);
      renderHotspotCard(h, s);
      announce('Selected: ' + h.label);
    } else {
      setSpot(ui.exView, null);
      renderPageCard(s);
    }
    updateExploreHeader();
    updateChips();
    setHashSilently('#explore/' + encodeURIComponent(ex.selected || String(s.slide)));
    ui.exPanel.scrollTop = 0;
    if (focusPanel) focusQuietly(ui.exPanel.querySelector('.panel-title'));
    ui.exPanel.classList.remove('enter');
    void ui.exPanel.offsetWidth; // restart the entry animation
    ui.exPanel.classList.add('enter');
  }

  function renderPageCard(s) {
    var p = clear(ui.exPanel);
    append(p, [
      kickerFor(s),
      el('h2', { class: 'panel-title', tabindex: '-1', text: s.headline || s.page }),
      s.message ? el('p', { class: 'lede', text: s.message }) : null
    ]);
    if (s.hotspots.length) {
      append(p, el('section', { class: 'feature-list' }, [
        el('h3', { class: 'panel-h3', text: 'On this page' }),
        el('p', { class: 'hint', text: 'Click any number or label on the slide, or pick one here.' }),
        el('ul', null, Engine.readingOrder(s.hotspots).map(function (h) {
          return el('li', null, el('button', {
            type: 'button', class: 'feature' + (state.explored[h.id] ? ' explored' : ''),
            on: { click: function () { selectHotspot(h.id, true); } }
          }, [el('span', { class: 'feature-dot', 'aria-hidden': 'true' }), el('span', { text: h.label }),
            state.explored[h.id] ? el('span', { class: 'sr-only', text: ' (explored)' }) : null]));
        }))
      ]));
    } else {
      append(p, el('p', { class: 'hint', text: 'No clickable features on this page yet.' }));
    }
    append(p, boardList(s.board, 'The Board may ask about this page'));
  }

  function renderHotspotCard(h, s) {
    var p = clear(ui.exPanel);
    append(p, [
      el('div', { class: 'panel-top' }, [
        kickerFor(s),
        el('button', { type: 'button', class: 'btn btn-small', text: 'Page overview', on: { click: function () { selectHotspot(null, true); } } })
      ]),
      el('h2', { class: 'panel-title', tabindex: '-1', text: h.label }),
      h.valueText ? el('p', { class: 'value-chip', text: h.valueText }) : null
    ]);
    if (h.qa.length) {
      append(p, el('ol', { class: 'qa' }, h.qa.map(function (item, i) {
        var ansId = 'ans-' + i;
        var ans = el('div', { class: 'qa-a', id: ansId, hidden: true, text: item.a || 'No answer written yet.' });
        var btn = el('button', {
          type: 'button', class: 'btn btn-small reveal', 'aria-expanded': 'false', 'aria-controls': ansId,
          text: 'Reveal answer'
        });
        btn.addEventListener('click', function () { toggleAnswer(btn, ans); });
        return el('li', { class: 'qa-item' }, [el('p', { class: 'qa-q', text: item.q }), btn, ans]);
      })));
      append(p, el('p', { class: 'hint keys', text: 'Space reveals the next answer. Esc goes back to the page.' }));
    }
    append(p, boardList(h.board, 'The Board may ask'));
    var order = Engine.readingOrder(s.hotspots);
    if (order.length > 1) {
      var next = order[(order.indexOf(h) + 1) % order.length];
      append(p, el('div', { class: 'panel-foot' }, el('button', {
        type: 'button', class: 'btn', text: 'Next feature: ' + next.label,
        on: { click: function () { selectHotspot(next.id, true); } }
      })));
    }
  }

  function toggleAnswer(btn, ans) {
    var open = ans.hidden;
    ans.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.textContent = open ? 'Hide answer' : 'Reveal answer';
    btn.closest('.qa-item').classList.toggle('revealed', open);
  }

  function revealNextAnswer() {
    var btns = ui.exPanel.querySelectorAll('.reveal[aria-expanded="false"]');
    if (!btns.length) return false;
    var item = btns[0].closest('.qa-item');
    toggleAnswer(btns[0], item.querySelector('.qa-a'));
    if (item.scrollIntoView) item.scrollIntoView({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
    return true;
  }

  function onExploreClick(ev) {
    var s = exSlide();
    if (!s) return;
    var btn = ev.target.closest ? ev.target.closest('.hs') : null;
    if (btn && ev.detail === 0) {
      // Keyboard or assistive-tech activation: select, never toggle off (Space also reveals answers).
      var id = btn.getAttribute('data-id');
      if (id !== state.explore.selected) selectHotspot(id);
      return;
    }
    var pt = pointFromEvent(ui.exView, ev);
    if (!pt) return;
    var hit = Engine.resolveClick(s.hotspots, pt.x, pt.y, state.ratio);
    if (!hit || hit.hotspot.id === state.explore.selected) selectHotspot(null);
    else selectHotspot(hit.hotspot.id);
  }

  function onExploreMove(ev) {
    var s = exSlide();
    if (!s || ev.pointerType === 'touch') return;
    var pt = pointFromEvent(ui.exView, ev);
    var hit = pt ? Engine.hitTest(s.hotspots, pt.x, pt.y) : null;
    setHover(hit ? hit.id : null);
  }

  function setHover(id) {
    var ex = state.explore;
    if (ex.hover === id) return;
    if (ex.hover && ex.buttons[ex.hover]) ex.buttons[ex.hover].classList.remove('is-hover');
    ex.hover = id;
    if (id && ex.buttons[id]) ex.buttons[id].classList.add('is-hover');
    ui.exView.root.classList.toggle('pointing', !!id);
  }

  function toggleShowAll() {
    var ex = state.explore;
    ex.showAll = !ex.showAll;
    ui.exView.root.classList.toggle('show-all', ex.showAll);
    ui.exToggle.setAttribute('aria-pressed', ex.showAll ? 'true' : 'false');
    saveStore();
    announce(ex.showAll ? 'Hotspots shown' : 'Hotspots hidden');
  }

  function onExploreKey(ev) {
    var k = ev.key;
    if (k === 'ArrowLeft') { goSlide(state.explore.index - 1); ev.preventDefault(); }
    else if (k === 'ArrowRight') { goSlide(state.explore.index + 1); ev.preventDefault(); }
    else if (k === 'h' || k === 'H') toggleShowAll();
    else if (k === 'Escape' && state.explore.selected) {
      var id = state.explore.selected;
      selectHotspot(null);
      if (document.activeElement && document.activeElement.classList.contains('hs') && state.explore.buttons[id]) {
        focusQuietly(state.explore.buttons[id]);
      }
    } else if ((k === ' ' || k === 'Spacebar') && state.explore.selected && !isOwnControl(ev.target)) {
      ev.preventDefault();
      revealNextAnswer();
    }
  }

  /* ---------- Play: setup ---------- */

  function openPlay(slideNum) {
    if (!state.play) state.play = freshPlay();
    var p = state.play;
    if (p.phase === 'round' && slideNum == null && state.screen === 'play') return;
    if (p.phase === 'round') abandonRun();
    if (p.phase === 'end' && slideNum == null) {
      show('play');
      showPlayPart('end');
      return;
    }
    state.play = freshPlay(p);
    if (slideNum != null && state.deck.bySlide[slideNum]) state.play.scope = 'page:' + slideNum;
    renderSetup();
    var entering = show('play');
    showPlayPart('setup');
    setHashSilently('#play' + (slideNum != null && state.deck.bySlide[slideNum] ? '/' + slideNum : ''));
    document.title = 'Face the Board | The Board Room';
    focusQuietly(ui.setupTitle);
  }

  function showPlayPart(part) {
    ui.playSetup.hidden = part !== 'setup';
    ui.playRound.hidden = part !== 'round';
    ui.playEnd.hidden = part !== 'end';
    document.body.setAttribute('data-play', part);
  }

  function renderSetup() {
    var p = state.play;
    var deck = state.deck;
    var scopes = ['main', 'appendix', 'all'];
    if (/^page:\d+$/.test(p.scope)) scopes.unshift(p.scope);
    clear(ui.setupScopes);
    scopes.forEach(function (sc) {
      var cap = Engine.capacity(deck, sc);
      var desc = sc === 'main' ? 'Pages 2 to 9: the story' : sc === 'appendix' ? 'Appendix I to VIII: the backup'
        : sc === 'all' ? 'The whole deck' : 'Only this page';
      ui.setupScopes.appendChild(el('button', {
        type: 'button', class: 'option', 'data-scope': sc, 'aria-pressed': sc === p.scope ? 'true' : 'false',
        on: { click: function () { p.scope = sc; updateSetup(); } }
      }, [
        el('span', { class: 'option-title', text: Engine.scopeLabel(deck, sc) }),
        el('span', { class: 'option-desc', text: desc }),
        el('span', { class: 'option-meta', text: cap ? cap + ' possible rounds' : 'Nothing to play yet' })
      ]));
    });
    clear(ui.setupLengths);
    LENGTHS.forEach(function (n) {
      ui.setupLengths.appendChild(el('button', {
        type: 'button', class: 'option option-len', 'data-length': String(n), 'aria-pressed': n === p.length ? 'true' : 'false',
        on: { click: function () { p.length = n; updateSetup(); } }
      }, [el('span', { class: 'option-title', text: String(n) }), el('span', { class: 'option-desc', text: 'rounds' })]));
    });
    updateSetup();
  }

  function updateSetup() {
    var p = state.play;
    Array.prototype.forEach.call(ui.setupScopes.children, function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-scope') === p.scope ? 'true' : 'false');
    });
    Array.prototype.forEach.call(ui.setupLengths.children, function (b) {
      b.setAttribute('aria-pressed', Number(b.getAttribute('data-length')) === p.length ? 'true' : 'false');
    });
    var cap = Engine.capacity(state.deck, p.scope);
    ui.setupStart.disabled = cap === 0;
    ui.setupNote.textContent = cap === 0
      ? 'There is nothing to play in this scope yet. Pick another one.'
      : cap < p.length ? 'This scope has material for ' + cap + ' rounds, so the run will be ' + cap + ' rounds long.' : '';
    var best = toNum(state.best[Engine.bestKey(p.scope, p.length)]);
    ui.setupBest.textContent = best ? 'Your best here: ' + fmtInt(best) : '';
  }

  /* ---------- Play: rounds ---------- */

  function startRun() {
    var prev = state.play;
    var run = Engine.buildRun(state.deck, { scope: prev.scope, length: prev.length });
    if (!run.rounds.length) { updateSetup(); return; }
    var p = state.play = freshPlay(prev);
    p.phase = 'round';
    p.run = run;
    setHashSilently('#play');
    show('play');
    showPlayPart('round');
    setZoom(ui.plStage, ui.plZoom, p.zoom);
    renderConfidence(false);
    if (run.shortBy) toast(run.note);
    nextRound();
  }

  function abandonRun() {
    stopTimer();
    if (state.play) state.play = freshPlay(state.play);
  }

  function currentRound() { var p = state.play; return p && p.run ? p.run.rounds[p.i] : null; }

  function nextRound() {
    var p = state.play;
    if (!p || p.phase !== 'round') return;
    p.i++;
    if (p.i >= p.run.rounds.length) { endRun(false); return; }
    renderRound();
  }

  function renderRound() {
    var p = state.play;
    var r = currentRound();
    var deck = state.deck;
    var slide = r.slide != null ? deck.bySlide[r.slide] : null;
    var v = ui.plView;
    p.rs = { answered: false, revealed: false, cursor: { x: 50, y: 50 }, cursorShown: false };
    clear(v.layer); clear(v.fx);
    setSpot(v, null);
    v.root.className = 'slide round-' + r.type;
    v.root.removeAttribute('tabindex');
    v.root.removeAttribute('role');
    v.root.removeAttribute('aria-label');
    setSlideImage(v, slide, deck.cover);
    ui.plStage.classList.remove('flash-good', 'flash-bad');
    updateHud(0);
    var panel = clear(ui.plPanel);
    panel.classList.remove('enter', 'shake');
    void panel.offsetWidth;
    panel.classList.add('enter');
    append(panel, el('div', { class: 'round-head' }, [
      el('span', { class: 'type-badge type-' + r.type, text: TYPE_NAMES[r.type] }),
      el('span', { class: 'round-page', text: slide ? slide.page + (slide.section ? ' \u00b7 ' + slide.section : '') : '' })
    ]));
    ROUND_RENDER[r.type](r, slide);
    ui.timer.classList.remove('stopped', 'low');
    startTimer(r.seconds);
    if (narrowScreen() && ui.playRound.scrollIntoView) ui.playRound.scrollIntoView({ block: 'start' });
    if (state.lastInput === 'key') focusRoundStart(r);
    var next = p.run.rounds[p.i + 1];
    if (next) preloadSlideNum(next.slide);
  }

  function narrowScreen() {
    return !!(window.matchMedia && window.matchMedia('(max-width: 899px)').matches);
  }

  /* Keyboard players keep a sensible focus from round to round (the Next button is gone by now). */
  function focusRoundStart(r) {
    var target = r.type === 'recall' ? ui.plPanel.querySelector('.choice')
      : r.type === 'find' ? ui.plView.root
      : ui.plReveal && ui.plReveal.btn;
    focusQuietly(target);
  }

  var ROUND_RENDER = {
    recall: function (r) {
      var h = state.deck.hotspotById[r.hotspotId];
      var v = ui.plView;
      h.mask.forEach(function (b) {
        var m = el('div', { class: 'mask' }, el('span', { text: '?' }));
        place(m, b);
        v.fx.appendChild(m);
      });
      var t = el('div', { class: 'target' });
      place(t, h.box);
      v.fx.appendChild(t);
      append(ui.plPanel, [
        el('p', { class: 'round-label', text: h.label }),
        el('h2', { class: 'round-prompt', text: h.prompt }),
        el('div', { class: 'choices', role: 'group', 'aria-label': 'Choices' }, r.choices.map(function (c, i) {
          return el('button', {
            type: 'button', class: 'choice', 'data-i': String(i),
            on: { click: function () { answerRecall(i, false); } }
          }, [el('kbd', { text: String(i + 1) }), el('span', { class: 'choice-text', text: c })]);
        })),
        el('p', { class: 'hint keys', text: 'Keys 1 to 4 answer.' })
      ]);
    },

    find: function (r) {
      var h = state.deck.hotspotById[r.hotspotId];
      var v = ui.plView;
      v.root.setAttribute('tabindex', '0');
      v.root.setAttribute('role', 'application');
      v.root.setAttribute('aria-label', 'Slide. Find ' + h.label + '. Use the arrow keys to move the marker and Enter to choose.');
      v.root.classList.add('finding');
      var cross = el('div', { class: 'crosshair', hidden: true });
      v.fx.appendChild(cross);
      ui.crosshair = cross;
      append(ui.plPanel, [
        el('p', { class: 'round-label', text: 'Find on the slide' }),
        el('h2', { class: 'round-prompt' }, [el('span', { class: 'find-word', text: 'Find: ' }), h.label]),
        el('p', { class: 'hint', text: 'Click (or tap) the spot on the slide. Keyboard: Tab to the slide, move with the arrow keys, press Enter.' }),
        el('div', { class: 'row' }, el('button', {
          type: 'button', class: 'btn', text: 'Skip',
          on: { click: function () { answerFind(null, 'skip'); } }
        }))
      ]);
    },

    explain: function (r) {
      var h = state.deck.hotspotById[r.hotspotId];
      setSpot(ui.plView, h.box);
      var item = h.qa[r.qIndex] || h.qa[0];
      append(ui.plPanel, [
        el('p', { class: 'round-label', text: h.label }),
        el('h2', { class: 'round-prompt serif', text: item.q }),
        el('p', { class: 'hint', text: 'Answer out loud as you would to the Board, then reveal.' })
      ]);
      appendRevealBlock(item.a);
    },

    board: function (r) {
      var b = state.deck.boardByN[r.boardN];
      ui.plView.root.classList.add('dimmed');
      var seat = DIRECTORS[(b.n - 1) % DIRECTORS.length];
      append(ui.plPanel, el('figure', { class: 'director' }, [
        el('div', { class: 'director-head' }, [
          el('span', { class: 'avatar', 'aria-hidden': 'true', text: 'D' + ((b.n - 1) % 9 + 1) }),
          el('span', null, [el('span', { class: 'director-name', text: seat }),
            el('span', { class: 'director-sub', text: 'Board question ' + b.n + (b.page ? ' \u00b7 ' + b.page : '') })])
        ]),
        el('blockquote', { class: 'director-q', text: b.q })
      ]));
      appendRevealBlock(b.a);
    }
  };

  function appendRevealBlock(answer) {
    var ans = el('div', { class: 'reveal-answer', hidden: true }, [
      el('p', { class: 'reveal-label', text: 'Model answer' }),
      el('p', { class: 'reveal-text', text: answer || 'No answer written yet.' })
    ]);
    var revealBtn = el('button', {
      type: 'button', class: 'btn btn-accent btn-big', on: { click: function () { revealRound(false); } }
    }, ['Reveal ', el('kbd', { text: 'Space' })]);
    var grade = el('div', { class: 'grade', hidden: true }, [
      el('p', { class: 'grade-q', text: 'Did you have it?' }),
      el('div', { class: 'row' }, [
        el('button', { type: 'button', class: 'btn btn-good btn-big', on: { click: function () { selfGrade(true); } } },
          ['I had it ', el('kbd', { text: 'Y' })]),
        el('button', { type: 'button', class: 'btn btn-big', on: { click: function () { selfGrade(false); } } },
          ['I missed it ', el('kbd', { text: 'N' })])
      ])
    ]);
    ui.plReveal = { ans: ans, btn: revealBtn, grade: grade };
    append(ui.plPanel, [el('div', { class: 'row' }, revealBtn), ans, grade]);
  }

  function revealRound(timedOut) {
    var p = state.play;
    var r = currentRound();
    if (!r || p.rs.answered || p.rs.revealed || (r.type !== 'explain' && r.type !== 'board')) return;
    p.rs.revealed = true;
    stopTimer();
    ui.timer.classList.add('stopped');
    ui.plReveal.btn.parentNode.hidden = true;
    ui.plReveal.ans.hidden = false;
    ui.plReveal.grade.hidden = false;
    if (timedOut) ui.plReveal.ans.insertBefore(el('p', { class: 'timeout-note', text: 'Time is up. Here is the answer.' }), ui.plReveal.ans.firstChild);
    var first = ui.plReveal.grade.querySelector('button');
    if (first) focusQuietly(first);
    ui.plReveal.ans.scrollIntoView && ui.plReveal.ans.scrollIntoView({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
  }

  function selfGrade(ok) {
    var p = state.play;
    if (!p.rs || !p.rs.revealed || p.rs.answered) return;
    ui.plReveal.grade.hidden = true;
    var r = currentRound();
    var h = r.hotspotId ? state.deck.hotspotById[r.hotspotId] : null;
    finishRound(ok, { timeFrac: 0, selfGraded: true, box: h ? h.box : null });
  }

  function answerRecall(i, timedOut) {
    var p = state.play;
    var r = currentRound();
    if (!r || r.type !== 'recall' || p.rs.answered) return;
    var h = state.deck.hotspotById[r.hotspotId];
    var frac = timeFrac();
    var correct = i === r.answer;
    Array.prototype.forEach.call(ui.plPanel.querySelectorAll('.choice'), function (b) {
      var bi = Number(b.getAttribute('data-i'));
      b.disabled = true;
      if (bi === r.answer) b.classList.add('right');
      else if (bi === i) b.classList.add('wrong');
      else b.classList.add('faded');
    });
    Array.prototype.forEach.call(ui.plView.fx.querySelectorAll('.mask'), function (m) { m.classList.add('lifted'); });
    finishRound(correct, {
      timeFrac: frac, box: h.box, why: h.qa[0] && h.qa[0].a,
      title: correct ? 'Correct' : timedOut ? 'Time is up' : 'Not quite',
      detail: correct ? null : 'The answer is ' + h.value + '.'
    });
  }

  function answerFind(pt, how) {
    var p = state.play;
    var r = currentRound();
    if (!r || r.type !== 'find' || p.rs.answered) return;
    var h = state.deck.hotspotById[r.hotspotId];
    var frac = timeFrac();
    var correct = !!pt && Engine.findHit(h.box, pt.x, pt.y, state.ratio);
    var v = ui.plView;
    v.root.classList.remove('finding');
    v.root.removeAttribute('tabindex');
    v.root.removeAttribute('role');
    v.root.removeAttribute('aria-label');
    if (ui.crosshair) ui.crosshair.hidden = true;
    var box = el('div', { class: 'answer-box ' + (correct ? 'good' : 'correct') });
    place(box, h.box);
    v.fx.appendChild(box);
    if (pt) {
      var mark = el('div', { class: 'click-mark ' + (correct ? 'good' : 'bad') });
      mark.style.left = pt.x + '%';
      mark.style.top = pt.y + '%';
      v.fx.appendChild(mark);
    }
    finishRound(correct, {
      timeFrac: frac, box: h.box, why: h.qa[0] && h.qa[0].a,
      title: correct ? 'Found it' : how === 'timeout' ? 'Time is up' : how === 'skip' ? 'Skipped' : 'Not there',
      detail: correct ? null : 'It is the box outlined in red.'
    });
  }

  function onPlayClick(ev) {
    var r = currentRound();
    if (!r || r.type !== 'find' || state.play.rs.answered) return;
    var pt = pointFromEvent(ui.plView, ev);
    if (pt) answerFind(pt, 'click');
  }

  function moveCrosshair(dx, dy) {
    var rs = state.play.rs;
    rs.cursor.x = clamp(rs.cursor.x + dx, 0, 100);
    rs.cursor.y = clamp(rs.cursor.y + dy * state.ratio, 0, 100);
    rs.cursorShown = true;
    if (ui.crosshair) {
      ui.crosshair.hidden = false;
      ui.crosshair.style.left = rs.cursor.x + '%';
      ui.crosshair.style.top = rs.cursor.y + '%';
    }
  }

  function finishRound(correct, info) {
    var p = state.play;
    var r = currentRound();
    if (!r || p.rs.answered) return;
    p.rs.answered = true;
    stopTimer();
    ui.timer.classList.add('stopped');
    p.answeredCount++;
    if (correct) { p.streak++; p.correct++; } else { p.streak = 0; }
    p.bestStreak = Math.max(p.bestStreak, p.streak);
    var pts = Engine.scoreAnswer(r.type, correct, info.timeFrac, p.streak);
    p.score += pts;
    p.confidence = Engine.nextConfidence(p.confidence, correct, p.streak);
    if (!correct) p.misses.push(missFor(r));
    updateHud(pts);
    renderConfidence(true);
    renderFeedback(r, correct, pts, info);
    effects(correct, pts, info.box);
  }

  function missFor(r) {
    var deck = state.deck;
    if (r.type === 'board') {
      var b = deck.boardByN[r.boardN];
      return { type: r.type, text: b.q, where: b.page || '', link: '#explore' + (r.slide != null ? '/' + r.slide : '') };
    }
    var h = deck.hotspotById[r.hotspotId];
    var s = deck.bySlide[h.slide];
    var text = r.type === 'recall' ? h.prompt : r.type === 'explain' ? (h.qa[r.qIndex] || h.qa[0]).q + ' (' + h.label + ')' : 'Find: ' + h.label;
    return { type: r.type, text: text, where: s ? s.page : '', link: '#explore/' + encodeURIComponent(h.id) };
  }

  function renderFeedback(r, correct, pts, info) {
    var p = state.play;
    var bonus = Engine.timeBonus(r.type, info.timeFrac);
    var mult = Engine.multiplier(p.streak);
    var title = info.title || (correct ? 'Good: the Board is satisfied' : 'Marked for review');
    var breakdown = correct
      ? '+' + fmtInt(pts) + (bonus || mult > 1 ? '  (100' + (bonus ? ' + ' + bonus + ' time' : '') + (mult > 1 ? ', x' + mult + ' streak' : '') + ')' : '')
      : (info.selfGraded ? 'No points. It goes on your review list.' : 'No points. The streak resets.');
    var isLast = p.i === p.run.rounds.length - 1;
    var nextBtn = el('button', { type: 'button', class: 'btn btn-dark btn-big next-btn', on: { click: nextRound } },
      [isLast ? 'See the verdict ' : 'Next round ', el('kbd', { text: 'Enter' })]);
    var box = el('div', { class: 'result ' + (correct ? 'good' : 'bad'), role: 'status' }, [
      el('p', { class: 'result-title', text: title }),
      info.detail ? el('p', { class: 'result-detail', text: info.detail }) : null,
      el('p', { class: 'result-points', text: breakdown }),
      info.why ? el('p', { class: 'result-why' }, [el('strong', { text: 'Why: ' }), info.why]) : null,
      el('div', { class: 'row' }, nextBtn)
    ]);
    ui.plPanel.appendChild(box);
    focusQuietly(nextBtn);
    if (box.scrollIntoView) box.scrollIntoView({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
    announce(title + '. ' + (correct ? fmtInt(pts) + ' points.' : '') + (info.detail ? ' ' + info.detail : ''));
  }

  function effects(correct, pts, box) {
    ui.plStage.classList.remove('flash-good', 'flash-bad');
    void ui.plStage.offsetWidth;
    ui.plStage.classList.add(correct ? 'flash-good' : 'flash-bad');
    if (!correct) {
      ui.plPanel.classList.remove('shake');
      void ui.plPanel.offsetWidth;
      ui.plPanel.classList.add('shake');
    }
    if (correct && pts > 0) {
      var f = el('div', { class: 'float-points', text: '+' + fmtInt(pts) });
      var b = box || [40, 40, 20, 20];
      f.style.left = (b[0] + b[2] / 2) + '%';
      f.style.top = clamp(b[1], 6, 94) + '%';
      ui.plView.fx.appendChild(f);
      setTimeout(function () { if (f.parentNode) f.parentNode.removeChild(f); }, 1400);
    }
  }

  function updateHud(pts) {
    var p = state.play;
    var n = p.run ? p.run.rounds.length : 0;
    ui.hudRound.textContent = Math.min(p.i + 1, n) + ' / ' + n;
    ui.hudScore.textContent = fmtInt(p.score);
    var mult = Engine.multiplier(p.streak);
    ui.hudStreak.textContent = String(p.streak);
    ui.hudMult.textContent = mult > 1 ? 'x' + mult : '';
    ui.hudStreakBox.classList.toggle('hot', p.streak >= 3);
    if (pts > 0) {
      ui.hudScoreBox.classList.remove('pop');
      void ui.hudScoreBox.offsetWidth;
      ui.hudScoreBox.classList.add('pop');
    }
  }

  function renderConfidence(animate) {
    var c = state.play.confidence;
    ui.confFill.style.width = c + '%';
    ui.confValue.textContent = Math.round(c) + '%';
    ui.confMeter.setAttribute('aria-valuenow', String(Math.round(c)));
    ui.confMeter.classList.toggle('low', c < 40);
    ui.confMeter.classList.toggle('high', c >= 80);
    if (!animate) ui.confFill.classList.add('instant'); else ui.confFill.classList.remove('instant');
  }

  /* ---------- Timer ---------- */

  function now() { return (window.performance && performance.now) ? performance.now() : Date.now(); }

  function startTimer(seconds) {
    stopTimer();
    state.play.timer = { total: seconds * 1000, start: now(), paused: 0, pausedAt: null, raf: 0 };
    tick();
  }

  function timerLeft(t) {
    var at = t.pausedAt != null ? t.pausedAt : now();
    return Math.max(0, t.total - (at - t.start - t.paused));
  }

  function timeFrac() {
    var t = state.play && state.play.timer;
    return t ? timerLeft(t) / t.total : 0;
  }

  function tick() {
    var t = state.play && state.play.timer;
    if (!t || t.pausedAt != null) return;
    var left = timerLeft(t);
    var frac = left / t.total;
    ui.timerFill.style.transform = 'scaleX(' + frac + ')';
    ui.timer.classList.toggle('low', frac < 0.25);
    ui.hudTime.textContent = Math.ceil(left / 1000) + 's';
    if (left <= 0) { onTimeout(); return; }
    t.raf = requestAnimationFrame(tick);
  }

  function stopTimer() {
    var t = state.play && state.play.timer;
    if (t) cancelAnimationFrame(t.raf);
    if (state.play) state.play.timer = null;
  }

  function onVisibility() {
    var t = state.play && state.play.timer;
    if (!t) return;
    if (document.hidden && t.pausedAt == null) {
      t.pausedAt = now();
      cancelAnimationFrame(t.raf);
    } else if (!document.hidden && t.pausedAt != null) {
      t.paused += now() - t.pausedAt;
      t.pausedAt = null;
      tick();
    }
  }

  function onTimeout() {
    var r = currentRound();
    if (!r) return;
    ui.hudTime.textContent = '0s';
    if (r.type === 'recall') answerRecall(-1, true);
    else if (r.type === 'find') answerFind(null, 'timeout');
    else { stopTimer(); revealRound(true); }
  }

  /* ---------- Play: end ---------- */

  function endRun(early) {
    var p = state.play;
    stopTimer();
    var played = early ? p.answeredCount : p.run.rounds.length;
    var key = Engine.bestKey(p.scope, p.run.requested);
    var prevBest = toNum(state.best[key]) || 0;
    var newBest = !early && p.score > prevBest;
    if (newBest) { state.best[key] = p.score; saveStore(); }
    p.phase = 'end';
    p.results = {
      early: early, played: played, score: p.score,
      accuracy: played ? Math.round(p.correct / played * 100) : 0,
      bestStreak: p.bestStreak, confidence: p.confidence, verdict: Engine.verdict(p.confidence),
      best: Math.max(prevBest, newBest ? p.score : 0), newBest: newBest,
      misses: p.misses.slice(), shortBy: p.run.shortBy, requested: p.run.requested,
      scopeLabel: Engine.scopeLabel(state.deck, p.scope)
    };
    renderEnd();
    showPlayPart('end');
    focusQuietly(ui.endTitle);
  }

  function renderEnd() {
    var res = state.play.results;
    var e = clear(ui.endBody);
    var stat = function (label, value, extra) {
      return el('div', { class: 'end-stat' + (extra ? ' ' + extra : '') }, [
        el('span', { class: 'end-stat-value', text: value }), el('span', { class: 'end-stat-label', text: label })
      ]);
    };
    ui.endTitle.textContent = res.verdict.title;
    ui.endCard.setAttribute('data-tone', res.verdict.tone);
    append(e, [
      el('p', { class: 'end-line', text: res.verdict.line }),
      el('div', { class: 'end-stats' }, [
        stat('Score', fmtInt(res.score), 'big'),
        stat('Accuracy', res.accuracy + '%'),
        stat('Best streak', String(res.bestStreak)),
        stat('Board confidence', Math.round(res.confidence) + '%')
      ]),
      el('p', { class: 'end-meta' }, [
        res.scopeLabel + ', ' + res.played + ' rounds. ',
        res.newBest ? el('strong', { class: 'new-best', text: 'New best score!' })
          : res.best ? 'Best for this scope and length: ' + fmtInt(res.best) + '.' : '',
        res.early ? ' Run ended early, so it does not count toward your best.' : '',
        res.shortBy ? ' The scope only had material for ' + res.played + ' of ' + res.requested + ' rounds.' : ''
      ])
    ]);
    if (res.misses.length) {
      append(e, el('section', { class: 'misses' }, [
        el('h3', { class: 'panel-h3', text: 'Review your misses (' + res.misses.length + ')' }),
        el('ul', null, res.misses.map(function (m) {
          return el('li', null, [
            el('span', { class: 'type-badge type-' + m.type, text: TYPE_NAMES[m.type] }),
            el('span', { class: 'miss-text' }, [m.text, m.where ? el('span', { class: 'miss-where', text: ' \u00b7 ' + m.where }) : null]),
            el('a', { class: 'btn btn-small', href: m.link, text: 'Review' })
          ]);
        }))
      ]));
    } else if (res.played) {
      append(e, el('p', { class: 'end-clean', text: 'No misses. Clean sheet.' }));
    }
  }

  /* ---------- Keyboard ---------- */

  function onKey(ev) {
    if (ev.ctrlKey || ev.metaKey || ev.altKey || isTypingTarget(ev.target)) return;
    if (state.screen === 'explore') onExploreKey(ev);
    else if (state.screen === 'play' && state.play && state.play.phase === 'round') onPlayKey(ev);
  }

  function onPlayKey(ev) {
    var p = state.play;
    var r = currentRound();
    if (!r || !p.rs) return;
    var k = ev.key;
    if (p.rs.answered) {
      if ((k === 'Enter' && !isOwnControl(ev.target)) || k === 'ArrowRight') { ev.preventDefault(); nextRound(); }
      return;
    }
    if (r.type === 'recall' && /^[1-4]$/.test(k)) {
      ev.preventDefault();
      if (Number(k) - 1 < r.choices.length) answerRecall(Number(k) - 1, false);
    } else if (r.type === 'find' && ev.target === ui.plView.root) {
      var step = ev.shiftKey ? 0.5 : 2;
      var moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
      if (moves[k]) { ev.preventDefault(); moveCrosshair(moves[k][0], moves[k][1]); }
      else if (k === 'Enter' || k === ' ') {
        ev.preventDefault();
        if (!p.rs.cursorShown) moveCrosshair(0, 0);
        else answerFind({ x: p.rs.cursor.x, y: p.rs.cursor.y }, 'key');
      }
    } else if (r.type === 'explain' || r.type === 'board') {
      if ((k === ' ' || k === 'Spacebar') && !p.rs.revealed && !isOwnControl(ev.target)) { ev.preventDefault(); revealRound(false); }
      else if (p.rs.revealed && (k === 'y' || k === 'Y')) { ev.preventDefault(); selfGrade(true); }
      else if (p.rs.revealed && (k === 'n' || k === 'N')) { ev.preventDefault(); selfGrade(false); }
    }
  }

  /* ---------- Boot ---------- */

  function boot() {
    state.deck = normalizeDeck(root.TRIUMPH_DECK);
    state.ratio = aspectRatio(state.deck);
    state.play = freshPlay();
    reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    loadStore();

    ui.screens = { home: $('screen-home'), explore: $('screen-explore'), play: $('screen-play') };
    ui.live = $('live');
    ui.toast = $('toast');
    ui.homeTitle = $('home-title');
    ui.homeStats = $('home-stats');
    ui.exTitle = $('ex-title');
    ui.exProgress = $('ex-progress');
    ui.exProgressBar = $('ex-progress-bar');
    ui.exChips = $('ex-chips');
    ui.exPanel = $('ex-panel');
    ui.exStage = $('ex-stage');
    ui.exPrev = $('ex-prev');
    ui.exNext = $('ex-next');
    ui.exToggle = $('ex-toggle');
    ui.exZoom = $('ex-zoom');
    ui.exPlay = $('ex-play');
    ui.playSetup = $('play-setup');
    ui.playRound = $('play-round');
    ui.playEnd = $('play-end');
    ui.setupTitle = $('setup-title');
    ui.setupScopes = $('setup-scopes');
    ui.setupLengths = $('setup-lengths');
    ui.setupNote = $('setup-note');
    ui.setupBest = $('setup-best');
    ui.setupStart = $('setup-start');
    ui.plStage = $('pl-stage');
    ui.plPanel = $('pl-panel');
    ui.plZoom = $('pl-zoom');
    ui.hudRound = $('hud-round');
    ui.hudScore = $('hud-score');
    ui.hudScoreBox = $('hud-score-box');
    ui.hudStreak = $('hud-streak');
    ui.hudMult = $('hud-mult');
    ui.hudStreakBox = $('hud-streak-box');
    ui.hudTime = $('hud-time');
    ui.confMeter = $('conf-meter');
    ui.confFill = $('conf-fill');
    ui.confValue = $('conf-value');
    ui.timer = $('timer');
    ui.timerFill = $('timer-fill');
    ui.endTitle = $('end-title');
    ui.endBody = $('end-body');
    ui.endCard = $('end-card');

    if (state.deck.cover) $('home-bg').style.setProperty('--cover', 'url("' + state.deck.cover.replace(/["\\]/g, '') + '")');

    ui.exView = makeSlideView(ui.exStage);
    ui.plView = makeSlideView(ui.plStage);
    renderChips();

    // Home
    $('go-explore').addEventListener('click', function () { go('#explore'); });
    $('go-play').addEventListener('click', function () {
      state.play = freshPlay(state.play); // a fresh setup, not the last end screen
      go('#play');
    });

    // Explore
    ui.exView.root.addEventListener('click', onExploreClick);
    ui.exView.root.addEventListener('pointermove', onExploreMove);
    ui.exView.root.addEventListener('pointerleave', function () { setHover(null); });
    ui.exPrev.addEventListener('click', function () { goSlide(state.explore.index - 1); });
    ui.exNext.addEventListener('click', function () { goSlide(state.explore.index + 1); });
    ui.exToggle.addEventListener('click', toggleShowAll);
    ui.exToggle.setAttribute('aria-pressed', state.explore.showAll ? 'true' : 'false');
    ui.exZoom.addEventListener('click', function () {
      state.explore.zoom = !state.explore.zoom;
      setZoom(ui.exStage, ui.exZoom, state.explore.zoom);
    });
    ui.exPlay.addEventListener('click', function () { if (exSlide()) go('#play/' + exSlide().slide); });

    // Play
    ui.setupStart.addEventListener('click', startRun);
    ui.plView.root.addEventListener('click', onPlayClick);
    ui.plZoom.addEventListener('click', function () {
      state.play.zoom = !state.play.zoom;
      setZoom(ui.plStage, ui.plZoom, state.play.zoom);
    });
    $('hud-quit').addEventListener('click', function () {
      if (state.play.phase !== 'round') return;
      if (state.play.answeredCount) endRun(true);
      else { abandonRun(); openPlay(null); }
    });
    $('end-again').addEventListener('click', startRun);
    $('end-setup').addEventListener('click', function () {
      state.play = freshPlay(state.play);
      openPlay(null);
    });
    $('end-explore').addEventListener('click', function () { go('#explore'); });

    Array.prototype.forEach.call(document.querySelectorAll('[data-go="home"]'), function (b) {
      b.addEventListener('click', function () { go(''); });
    });

    document.addEventListener('keydown', onKey);
    document.addEventListener('keydown', function () { state.lastInput = 'key'; }, true);
    document.addEventListener('pointerdown', function () { state.lastInput = 'pointer'; }, true);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('hashchange', route);
    document.body.classList.add('ready');
    route();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})(typeof window !== 'undefined' ? window : globalThis);
