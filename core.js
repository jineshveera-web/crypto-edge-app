/* Crypto Edge - prediction engine v2.
   Pure functions, no DOM. Works in the browser (window.CE) and in Node (module.exports).

   1. prepare()     candles (1h, 4h or 1d) -> indicators, two higher timeframes, funding + open interest (no look-ahead)
   2. setupsAt()    candidate trades from both source apps, plus a Turtle trailing-exit trend trade
   3. simulate()    what really happened after each setup, net of fees, slippage and funding.
                    Fill contract: signal known at the close of bar i; market = open of bar i+1;
                    limit = order at bar i's close, filled only if bar i+1 trades back to it, else missed.
   4. features()    30 inputs describing the setup when it fired (+ one flag per strategy)
   5. fitPipeline   L2 logistic regression + Platt calibration -> P(win); EV from each strategy's real average win / loss
   6. walkForward   expanding-window test on unseen data -> honest edge verdict
*/
(function (root) {
  "use strict";
  var H = 3600000, D = 24 * H;

  /* Each base timeframe: two higher timeframes for context, lookbacks in bars, max hold in bars, history to load. */
  var TF = {
    "1h": { id: "1h", ms: H, label: "1 hour", htf: [4 * H, D], hn: ["4h", "Daily"], sh: 24, lg: 168, rank: 720, hold: { std: 48, rsi: 24, trend: 240, prime: 240, poc: 30, day: 24 }, days: 180, shN: "24h", lgN: "7d" },
    "4h": { id: "4h", ms: 4 * H, label: "4 hours", htf: [D, 7 * D], hn: ["Daily", "Weekly"], sh: 6, lg: 42, rank: 180, hold: { std: 30, rsi: 12, trend: 120, prime: 120, poc: 30, day: 6 }, days: 720, shN: "24h", lgN: "7d" },
    "1d": { id: "1d", ms: D, label: "1 day", htf: [7 * D, 28 * D], hn: ["Weekly", "Monthly"], sh: 3, lg: 20, rank: 120, hold: { std: 20, rsi: 10, trend: 100, prime: 100, poc: 30, day: 2 }, days: 1440, shN: "3d", lgN: "20d" }
  };

  /* ------------------------------------------------------------------ indicators */
  function ema(a, n) { var k = 2 / (n + 1), o = new Float64Array(a.length), e = a[0]; for (var i = 0; i < a.length; i++) { e = i ? a[i] * k + e * (1 - k) : a[0]; o[i] = e; } return o; }
  function rsi(c, n) {
    n = n || 14; var o = new Float64Array(c.length).fill(NaN), g = 0, l = 0, i, d; if (c.length <= n) return o;
    for (i = 1; i <= n; i++) { d = c[i] - c[i - 1]; if (d > 0) g += d; else l -= d; } g /= n; l /= n; o[n] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
    for (i = n + 1; i < c.length; i++) { d = c[i] - c[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); }
    return o;
  }
  function atr(h, l, c, n) {
    n = n || 14; var o = new Float64Array(c.length).fill(NaN), a = 0, i, tr; if (c.length <= n) return o;
    for (i = 1; i < c.length; i++) { tr = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])); if (i <= n) { a += tr; if (i === n) { a /= n; o[i] = a; } } else { a = (a * (n - 1) + tr) / n; o[i] = a; } }
    return o;
  }
  function sma(a, n) { var o = new Float64Array(a.length).fill(NaN), s = 0; for (var i = 0; i < a.length; i++) { s += a[i]; if (i >= n) s -= a[i - n]; if (i >= n - 1) o[i] = s / n; } return o; }
  /* highest high / lowest low of the PREVIOUS n bars (bar i excluded) */
  function chan(S, n) {
    var hi = new Float64Array(S.n).fill(NaN), lo = new Float64Array(S.n).fill(NaN);
    for (var i = n; i < S.n; i++) { var a = -Infinity, b = Infinity; for (var k = i - n; k < i; k++) { if (S.h[k] > a) a = S.h[k]; if (S.l[k] < b) b = S.l[k]; } hi[i] = a; lo[i] = b; }
    return { hi: hi, lo: lo };
  }
  function cols(bars) {
    var n = bars.length, S = { n: n, t: new Float64Array(n), o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n), v: new Float64Array(n) };
    for (var i = 0; i < n; i++) { var b = bars[i]; S.t[i] = b.t; S.o[i] = b.o; S.h[i] = b.h; S.l[i] = b.l; S.c[i] = b.c; S.v[i] = b.v || 0; }
    return S;
  }
  /* complete higher-timeframe bars only (UTC aligned) */
  function resample(S, ms, base) {
    var per = Math.round(ms / base), out = [], cur = null;
    for (var i = 0; i < S.n; i++) {
      var g = Math.floor(S.t[i] / ms) * ms;
      if (!cur || cur.t !== g) { if (cur && cur.k === per) out.push(cur); cur = { t: g, o: S.o[i], h: S.h[i], l: S.l[i], c: S.c[i], v: S.v[i], k: 1 }; }
      else { cur.h = Math.max(cur.h, S.h[i]); cur.l = Math.min(cur.l, S.l[i]); cur.c = S.c[i]; cur.v += S.v[i]; cur.k++; }
    }
    if (cur && cur.k === per) out.push(cur);
    return cols(out);
  }
  function htf(S, ms, base) {
    var X = resample(S, ms, base); X.e20 = ema(X.c, 20); X.e50 = ema(X.c, 50); X.atr = atr(X.h, X.l, X.c, 14);
    var map = new Int32Array(S.n).fill(-1), j = -1; /* last higher bar CLOSED when base bar i closed */
    for (var i = 0; i < S.n; i++) { var ct = S.t[i] + base; while (j + 1 < X.n && X.t[j + 1] + ms <= ct) j++; map[i] = j; }
    X.map = map; return X;
  }
  /* Align a sparse time series [{t,v}] to bars: last value stamped strictly before the bar's close. */
  function alignSeries(S, base, list) {
    var o = new Float64Array(S.n).fill(NaN); if (!list || !list.length) return o;
    var j = -1; for (var i = 0; i < S.n; i++) { var ct = S.t[i] + base; while (j + 1 < list.length && list[j + 1].t < ct) j++; if (j >= 0) o[i] = list[j].v; }
    return o;
  }

  /* bars: [{t,o,h,l,c,v}] ascending; tf: "1h"|"4h"|"1d"; ext: {fund:[{t,v}], oi:[{t,v}]} optional */
  function prepare(bars, tf, ext) {
    var T = TF[tf || "1h"], S = cols(bars); S.tf = T; S.ms = T.ms;
    S.e20 = ema(S.c, 20); S.e50 = ema(S.c, 50); S.e200 = ema(S.c, 200); S.rsi = rsi(S.c, 14); S.atr = atr(S.h, S.l, S.c, 14); S.vavg = sma(S.v, 20);
    var c20 = chan(S, 20), c10 = chan(S, 10); S.hi20 = c20.hi; S.lo20 = c20.lo; S.hi10 = c10.hi; S.lo10 = c10.lo;
    S.x1 = htf(S, T.htf[0], T.ms); S.x2 = htf(S, T.htf[1], T.ms);
    primeInd(S); vpInd(S); hmInd(S); smcInd(S); pocInd(S); lpvInd(S); S.adx = adx(S, 14);
    ext = ext || {};
    S.fund = alignSeries(S, T.ms, ext.fund);
    /* funding averaged over the last 3 days of settlements */
    S.fund3 = new Float64Array(S.n).fill(NaN);
    if (ext.fund && ext.fund.length) { var F = ext.fund, a = 0, q = 0, s = 0, j = -1;
      for (var i = 0; i < S.n; i++) { var ct = S.t[i] + T.ms; while (j + 1 < F.length && F[j + 1].t < ct) { j++; s += F[j].v; } while (a <= j && F[a].t < ct - 3 * D) { s -= F[a].v; a++; } q = j - a + 1; if (q > 0) S.fund3[i] = s / q; } }
    S.oi = alignSeries(S, T.ms, ext.oi);
    S.hasExt = !!(ext.fund && ext.fund.length && ext.oi && ext.oi.length);
    S.fev = ext.fund && ext.fund.length ? ext.fund.slice().sort(function (a, b) { return a.t - b.t; }) : null;
    return S;
  }
  /* ---- Prime Swing (rebuilt from the video's description) ----
     Baseline: Kaufman adaptive MA (fast when price moves with strength, slow when it drifts sideways).
     Band: baseline +/- 1 ATR. Signal when ALL hold: close outside the band, baseline slope steeper than its
     100-bar average, and close at least 1.3 ATR from the baseline. Always in: a signal only fires when it
     flips the current direction. Bollinger(20,2) and RSI are used for the "overheated" take-profits. */
  var PR = { band: 1.0, dist: 1.3, slopeK: 1.2, slopeN: 100, tpA: [2, 4, 6], stopA: 4, frac: 0.25 };
  function primeInd(S) {
    var n = S.n, c = S.c, k = new Float64Array(n), f = 2 / 3, sl = 2 / 31, i, j;
    k[0] = c[0];
    for (i = 1; i < n; i++) {
      if (i < 10) { k[i] = c[i]; continue; }
      var ch = Math.abs(c[i] - c[i - 10]), vo = 0; for (j = i - 9; j <= i; j++) vo += Math.abs(c[j] - c[j - 1]);
      var er = vo ? ch / vo : 0, sc = (er * (f - sl) + sl) * (er * (f - sl) + sl); k[i] = k[i - 1] + sc * (c[i] - k[i - 1]);
    }
    S.kama = k; S.psig = new Int8Array(n); S.bbU = new Float64Array(n).fill(NaN); S.bbL = new Float64Array(n).fill(NaN);
    var slope = new Float64Array(n).fill(NaN), regime = 0, sum = 0, cnt = 0;
    for (i = 3; i < n; i++) if (S.atr[i] > 0) slope[i] = Math.abs(k[i] - k[i - 3]) / S.atr[i];
    for (i = 20; i < n; i++) { var m = 0, v = 0; for (j = i - 19; j <= i; j++) m += c[j]; m /= 20; for (j = i - 19; j <= i; j++) v += (c[j] - m) * (c[j] - m); v = Math.sqrt(v / 20); S.bbU[i] = m + 2 * v; S.bbL[i] = m - 2 * v; }
    for (i = 3; i < n; i++) {
      var A = S.atr[i], q = slope[i];
      if (i - PR.slopeN >= 3 && slope[i - PR.slopeN] === slope[i - PR.slopeN]) { sum -= slope[i - PR.slopeN]; cnt--; }
      var avgS = cnt ? sum / cnt : NaN;
      if (A > 0 && cnt >= PR.slopeN * 0.8 && q > PR.slopeK * avgS) {
        var dir = k[i] - k[i - 3] > 0 ? 1 : -1, away = (c[i] - k[i]) * dir;
        if (away > PR.band * A && away >= PR.dist * A && dir !== regime) { S.psig[i] = dir; regime = dir; }
      }
      if (q === q) { sum += q; cnt++; }
    }
  }
  /* Prime exit: hard stop (4 ATR, sits on the exchange), take 25% of what is left at 2/4/6 ATR, then 25% more on each
     overheating sign (RSI back under 70 / over 30, or close back inside the Bollinger band). After TP3, close the
     rest if a candle closes on the wrong side of the entry. Opposite signal closes the rest. ex = average exit price. */
  function primeExit(S, from, d, e, sl, hold, upto) {
    var A = Math.abs(e - sl) / PR.stopA, rem = 1, got = 0, tps = 0, end = upto != null ? Math.min(upto, S.n - 1) : S.n - 1, j;
    var parts = [];
    function part(px, fr, why) { if (fr <= 0) return; got += fr * px; rem -= fr; parts.push({ j: j, t: S.t[j], fr: +fr.toFixed(6), px: px, why: why }); }
    function done(px, why) { part(px, rem, why); return { ex: got, why: why + (tps ? " after " + tps + " TP" : ""), j: j, tps: tps, rem: 0, parts: parts }; }
    for (j = from; j <= end && j < from + hold; j++) {
      if (j > from && (d > 0 ? S.o[j] <= sl : S.o[j] >= sl)) return done(S.o[j], "SL");
      if (d > 0 ? S.l[j] <= sl : S.h[j] >= sl) return done(sl, "SL");
      while (tps < 3) { var lv = e + d * PR.tpA[tps] * A; if (d > 0 ? S.h[j] >= lv : S.l[j] <= lv) { part(lv, rem * PR.frac, "TP" + (tps + 1)); tps++; } else break; }
      if (tps >= 3 && j > 0) {
        var hot = d > 0 ? (S.rsi[j - 1] > 70 && S.rsi[j] <= 70) || (S.c[j - 1] > S.bbU[j - 1] && S.c[j] <= S.bbU[j]) : (S.rsi[j - 1] < 30 && S.rsi[j] >= 30) || (S.c[j - 1] < S.bbL[j - 1] && S.c[j] >= S.bbL[j]);
        if (hot) { part(S.c[j], rem * PR.frac, "TP" + (tps + 1) + " overheated"); tps++; }
        if (d * (S.c[j] - e) < 0) return done(S.c[j], "BE");
      }
      if (S.psig[j] === -d) return done(S.c[j], "FLIP");
    }
    if (upto != null && j <= from + hold - 1) return { ex: null, why: "open", j: end, tps: tps, rem: rem, got: got, parts: parts };
    if (from + hold - 1 < S.n) { j = from + hold - 1; return done(S.c[j], "TIME"); }
    return null;
  }
  /* ---- Volume profile (from the volume-profile video) ----
     Each completed period (UTC day on 1h, Monday-start week on 4h, 4 weeks on 1d) gets a profile: every candle's volume
     is spread evenly across the prices it traded through, in 40 price bins. POC = busiest bin; value area = bins around
     the POC holding 70% of the volume (VAH / VAL = its edges). A POC is "naked" until price trades back through it. */
  var VP = { bins: 40, va: 0.7 };
  function vpPeriod(t, ms) { var D4 = 4 * D; return ms === H ? Math.floor(t / D) * D : ms === 4 * H ? Math.floor((t - D4) / (7 * D)) * 7 * D + D4 : Math.floor((t - D4) / (28 * D)) * 28 * D + D4; }
  function profileOf(S, a, b) {
    var lo = Infinity, hi = -Infinity, i, k, B = VP.bins;
    for (i = a; i <= b; i++) { if (S.l[i] < lo) lo = S.l[i]; if (S.h[i] > hi) hi = S.h[i]; }
    if (!(hi > lo)) return null;
    var w = (hi - lo) / B, vol = new Float64Array(B), tot = 0;
    for (i = a; i <= b; i++) {
      var v = S.v[i] > 0 ? S.v[i] : 1, l = S.l[i], h = S.h[i], k0 = Math.min(B - 1, Math.floor((l - lo) / w)), k1 = Math.min(B - 1, Math.floor((h - lo) / w));
      if (h <= l || k0 === k1) { vol[k0] += v; tot += v; continue; }
      for (k = k0; k <= k1; k++) { var ov = Math.min(h, lo + (k + 1) * w) - Math.max(l, lo + k * w); if (ov > 0) { vol[k] += v * ov / (h - l); } }
      tot += v;
    }
    var pk = 0; for (k = 1; k < B; k++) if (vol[k] > vol[pk]) pk = k;
    var acc = vol[pk], up = pk, dn = pk;
    while (acc < VP.va * tot && (up < B - 1 || dn > 0)) { var u = up < B - 1 ? vol[up + 1] : -1, d = dn > 0 ? vol[dn - 1] : -1; if (u >= d) { up++; acc += u; } else { dn--; acc += d; } }
    return { poc: lo + (pk + 0.5) * w, vah: lo + (up + 1) * w, val: lo + dn * w, lo: lo, hi: hi };
  }
  function vpInd(S) {
    var n = S.n, per = [], cur = -1, i;
    S.vpCur = new Int32Array(n);
    for (i = 0; i < n; i++) { var p = vpPeriod(S.t[i], S.ms); if (cur < 0 || per[cur].t !== p) { per.push({ t: p, a: i, b: i }); cur++; } else per[cur].b = i; S.vpCur[i] = cur; }
    per.forEach(function (q) { q.prof = profileOf(S, q.a, q.b); q.touch = Infinity; if (!q.prof) return; for (var j = q.b + 1; j < n; j++) if (S.l[j] <= q.prof.poc && S.h[j] >= q.prof.poc) { q.touch = j; break; } });
    S.vp = per;
  }
  /* ---- POC pullback (from the "POC pullback strategy spec") ----
     Rolling profile of the 50 candles BEFORE the signal candle (t-50 .. t-1; candle t is never in its own profile), 50 bins.
     Each candle's volume is spread over the bins its low-high range overlaps, in proportion to the overlap (a candle with
     high == low puts it all in one bin). This approximates TradingView's profile, which uses lower-timeframe data.
     POC = centre of the busiest bin (ties: the one nearest the last window close). Value area: grow from the POC bin, adding
     the busier neighbour (both when equal, one side when the other is exhausted) until it holds 70% of the volume. */
  var POC = { profileBars: 50, bins: 50, va: 0.7, pullback: 10, stopLook: 3, stopBuf: 0.25, minRisk: 0.5, maxRisk: 2.5, minTp1R: 0.5, minTp2R: 1.5, tp1Share: 0.5, be: false, hold: 30, demandBand: 0.5, swing: 2 };
  function pocProfile(S, a, b) {
    var B = POC.bins, lo = Infinity, hi = -Infinity, il = -1, ih = -1, i, k;
    for (i = a; i <= b; i++) { if (S.l[i] <= lo) { lo = S.l[i]; il = i; } if (S.h[i] >= hi) { hi = S.h[i]; ih = i; } }
    if (!(hi > lo)) return null;
    var w = (hi - lo) / B, vol = new Float64Array(B), tot = 0;
    function edge(q) { return q >= B ? hi : lo + q * w; }
    for (i = a; i <= b; i++) {
      var v = S.v[i] > 0 ? S.v[i] : 0, l = S.l[i], h = S.h[i]; if (!v) continue;
      tot += v;
      var k0 = Math.max(0, Math.min(B - 1, Math.floor((l - lo) / w))), k1 = Math.max(0, Math.min(B - 1, Math.floor((h - lo) / w)));
      if (h <= l || k0 === k1) { vol[k0] += v; continue; }
      var got = 0, last = -1;
      for (k = k0; k <= k1; k++) { var ov = Math.min(h, edge(k + 1)) - Math.max(l, edge(k)); if (ov > 0) { var add = v * ov / (h - l); vol[k] += add; got += add; last = k; } }
      if (last >= 0) vol[last] += v - got; /* floating-point remainder: keeps the volume exactly conserved */
    }
    if (!(tot > 0)) return null;
    var pk = 0, lc = S.c[b];
    for (k = 1; k < B; k++) if (vol[k] > vol[pk] || (vol[k] === vol[pk] && Math.abs(lo + (k + 0.5) * w - lc) < Math.abs(lo + (pk + 0.5) * w - lc))) pk = k;
    var acc = vol[pk], up = pk, dn = pk;
    while (acc < POC.va * tot - 1e-9 * tot) {
      var u = up < B - 1 ? vol[up + 1] : -1, d = dn > 0 ? vol[dn - 1] : -1;
      if (u < 0 && d < 0) break;
      if (u > d) { up++; acc += u; } else if (d > u) { dn--; acc += d; } else { up++; dn--; acc += u + d; }
    }
    return { poc: lo + (pk + 0.5) * w, vah: edge(up + 1), val: edge(dn), lo: lo, hi: hi, il: il, ih: ih, vol: vol, tot: tot, acc: acc };
  }
  function pocInd(S) {
    var n = S.n, N = POC.profileBars; S.pocP = new Array(n);
    for (var i = N; i < n; i++) { var P = pocProfile(S, i - N, i - 1); if (P) { delete P.vol; S.pocP[i] = P; } }
  }
  /* Levels of a POC pullback on closed candle i for side d, or null. Uses only candles up to i (the profile only up to i-1).
     Risk and targets are measured from the signal close; the trade itself is re-anchored to the real fill like every strategy. */
  function pocLevels(S, i, d) {
    var P = S.pocP && S.pocP[i], A = S.atr[i], c = S.c, k; if (!P || !(A > 0) || i < 200 + POC.profileBars) return null;
    var trend = d > 0 ? S.e50[i] > S.e200[i] && c[i] > S.e200[i] : S.e50[i] < S.e200[i] && c[i] < S.e200[i]; if (!trend) return null;
    if (d > 0 ? !(P.il < P.ih) : !(P.ih < P.il)) return null; /* window was an up-leg (down-leg for shorts) */
    var reached = -1; for (k = i - 1; k >= i - POC.pullback; k--) if (d > 0 ? S.h[k] >= P.vah : S.l[k] <= P.val) { reached = k; break; }
    if (reached < 0) return null; /* pulled back from the value-area edge */
    if (d > 0 ? !(S.l[i] <= P.poc && c[i] > P.poc) : !(S.h[i] >= P.poc && c[i] < P.poc)) return null; /* touch and hold */
    if (d * (c[i] - S.o[i]) <= 0) return null; /* trigger candle */
    if (d > 0 ? !(S.l[i] > P.val) : !(S.h[i] < P.vah)) return null; /* value held */
    var ext = d > 0 ? Infinity : -Infinity; for (k = i - POC.stopLook + 1; k <= i; k++) ext = d > 0 ? Math.min(ext, S.l[k]) : Math.max(ext, S.h[k]);
    return { P: P, A: A, reached: reached, stop: ext - d * POC.stopBuf * A, tp1: d > 0 ? P.vah : P.val, tp2: d > 0 ? P.hi : P.lo };
  }
  /* Variant B: the lowest swing low (highest swing high) of the window within 0.5 ATR of the POC. Swing = beyond the 2
     candles each side; only candles up to i-3 qualify, so both right-hand neighbours closed before the signal. */
  function pocSwing(S, i, d, P, A) {
    var N = POC.profileBars, w = POC.swing, best = null;
    for (var j = Math.max(w, i - N); j <= i - 3; j++) {
      var x = d > 0 ? S.l[j] : S.h[j], ok = true;
      for (var q = 1; q <= w && ok; q++) if (d > 0 ? !(x < S.l[j - q] && x < S.l[j + q]) : !(x > S.h[j - q] && x > S.h[j + q])) ok = false;
      if (!ok || Math.abs(x - P.poc) > POC.demandBand * A) continue;
      if (best == null || (d > 0 ? x < best : x > best)) best = x;
    }
    return best;
  }
  function pocSetups(S, i) {
    var out = [];
    for (var d = -1; d <= 1; d += 2) {
      var L = pocLevels(S, i, d); if (!L) continue;
      var mk = function (id, stopPx) {
        var c = S.c[i], risk = d * (c - stopPx); if (risk < POC.minRisk * L.A || risk > POC.maxRisk * L.A) return;
        var r1 = d * (L.tp1 - c) / risk, r2 = d * (L.tp2 - c) / risk; if (r1 < POC.minTp1R || r2 < POC.minTp2R) return;
        out.push({ s: id, d: d, stopA: risk / L.A, tpR: r2, tp1R: r1 });
      };
      mk("poc", L.stop);
      var sw = pocSwing(S, i, d, L.P, L.A);
      if (sw != null) { var s2 = sw - d * POC.stopBuf * L.A; mk("pocd", d > 0 ? Math.min(L.stop, s2) : Math.max(L.stop, s2)); }
    }
    return out;
  }
  /* Two-part exit: TP1 closes half, the rest runs to TP2 under the same stop (or at entry if POC.be). Stop is checked first
     on every candle; a candle that opens past a level fills at its open. Time exit at the close of the 30th candle. */
  function halfExit(S, from, d, e, sl, tp1, tp2, hold, upto) {
    var rem = 1, got = 0, tps = 0, parts = [], end = upto != null ? Math.min(upto, S.n - 1) : S.n - 1, j, stop = sl;
    function part(px, fr, why) { if (fr <= 0) return; got += fr * px; rem -= fr; parts.push({ j: j, t: S.t[j], fr: +fr.toFixed(6), px: px, why: why }); }
    function done(px, why) { part(px, rem, why); return { ex: got, why: (tps ? "TP1 then " : "") + why, j: j, tps: tps, rem: 0, parts: parts }; }
    function tp1Hit(px) { part(px, POC.tp1Share, "TP1"); tps = 1; }
    var sw = function () { return tps && POC.be ? "BE" : "SL"; };
    for (j = from; j <= end && j < from + hold; j++) {
      var nb = stop; /* a stop moved on this candle starts counting on the next one */
      if (j > from) {
        if (d > 0 ? S.o[j] <= stop : S.o[j] >= stop) return done(S.o[j], sw());
        if (!tps && (d > 0 ? S.o[j] >= tp1 : S.o[j] <= tp1)) { tp1Hit(S.o[j]); if (POC.be) nb = e; }
        if (tps && (d > 0 ? S.o[j] >= tp2 : S.o[j] <= tp2)) return done(S.o[j], "TP2");
      }
      if (d > 0 ? S.l[j] <= stop : S.h[j] >= stop) return done(stop, sw());
      if (!tps && (d > 0 ? S.h[j] >= tp1 : S.l[j] <= tp1)) { tp1Hit(tp1); if (POC.be) nb = e; }
      if (tps && (d > 0 ? S.h[j] >= tp2 : S.l[j] <= tp2)) return done(tp2, "TP2");
      stop = nb;
    }
    if (upto != null && j <= from + hold - 1) return { ex: null, why: "open", j: end, tps: tps, rem: rem, got: got, parts: parts };
    if (from + hold - 1 < S.n) { j = from + hold - 1; return done(S.c[j], "TIME"); }
    return null;
  }
  /* ---- Liquidity pivot (from the "liquidity pivot" video) ----
     A fast run (at least 2 ATR within 3 candles) into a level price has already turned at (2+ swing lows/highs within
     0.3 ATR in the last 100 candles), a rejection candle with a wick of at least half its range, then confirmation: the
     first later candle (within 3) that closes beyond the rejection candle. Enter on that close; stop past the extreme;
     target where the run started, at least 1.5R. Swing points count only once confirmed (2 candles each side). */
  var LPV = { run: 2, runBars: 3, look: 100, tol: 0.3, past: 0.5, tag: 0.25, wick: 0.5, confBars: 3, minR: 1.5, maxR: 6 };
  function lpvInd(S) {
    var n = S.n, ph = new Int8Array(n), pl = new Int8Array(n), k, q;
    for (k = 2; k < n - 2; k++) {
      var isH = true, isL = true;
      for (q = k - 2; q <= k + 2; q++) { if (q === k) continue; if (S.h[q] >= S.h[k] && (q > k || S.h[q] > S.h[k])) isH = false; if (S.l[q] <= S.l[k] && (q > k || S.l[q] < S.l[k])) isL = false; }
      if (isH) ph[k] = 1; if (isL) pl[k] = 1;
    }
    S.lpH = ph; S.lpL = pl;
  }
  /* a level that has turned price at least twice, which candle r tagged or poked through; null if none */
  function lpvLevel(S, r, d, A) {
    var x = d > 0 ? S.l[r] : S.h[r], piv = d > 0 ? S.lpL : S.lpH, a = Math.max(2, r - LPV.look), best = null;
    for (var k = r - 3; k >= a; k--) {
      if (!piv[k]) continue;
      var L = d > 0 ? S.l[k] : S.h[k];
      if (d > 0 ? !(x <= L + LPV.tag * A && x >= L - LPV.past * A) : !(x >= L - LPV.tag * A && x <= L + LPV.past * A)) continue;
      var touches = 0;
      for (var j = r - 3; j >= a; j--) if (piv[j] && Math.abs((d > 0 ? S.l[j] : S.h[j]) - L) <= LPV.tol * A) touches++;
      if (touches >= 2) { best = L; break; }
    }
    return best;
  }
  function lpvSetups(S, i) {
    var out = [], c = S.c, k;
    for (var d = -1; d <= 1; d += 2) {
      for (var r = i - 1; r >= i - LPV.confBars && r >= LPV.look; r--) {
        var A = S.atr[r], rg = S.h[r] - S.l[r]; if (!(A > 0) || !(rg > 0)) continue;
        /* rejection candle: long wick against the run */
        var wick = d > 0 ? Math.min(S.o[r], c[r]) - S.l[r] : S.h[r] - Math.max(S.o[r], c[r]);
        if (wick < LPV.wick * rg) continue;
        /* the run into it: at least 2 ATR from the start of the last 3 candles to the extreme */
        var start = d > 0 ? -Infinity : Infinity;
        for (k = r - LPV.runBars; k <= r; k++) start = d > 0 ? Math.max(start, S.h[k]) : Math.min(start, S.l[k]);
        var ext = d > 0 ? S.l[r] : S.h[r];
        if (d * (start - ext) < LPV.run * A) continue;
        /* the extreme still holds, and candle i is the first to close beyond the rejection candle */
        var ok = true;
        for (k = r + 1; k <= i && ok; k++) if (d > 0 ? S.l[k] < ext : S.h[k] > ext) ok = false;
        for (k = r + 1; k < i && ok; k++) if (d > 0 ? c[k] > S.h[r] : c[k] < S.l[r]) ok = false;
        if (!ok || !(d > 0 ? c[i] > S.h[r] : c[i] < S.l[r])) continue;
        if (lpvLevel(S, r, d, A) == null) continue;
        var sa = structStop(S, i, d, ext); if (!sa) continue;
        var tr = d * (start - c[i]) / (sa * S.atr[i]);
        if (tr >= LPV.minR) out.push({ s: "lpv", d: d, stopA: sa, tpR: Math.min(LPV.maxR, tr) });
        break;
      }
    }
    return out;
  }
  /* ---- Regime: ADX(14), Wilder smoothing. Trending when ADX >= 20, ranging when ADX < 25 (both allowed in between). */
  function adx(S, n) {
    var N = S.n, out = new Float64Array(N).fill(NaN), tr = 0, pd = 0, md = 0, dx = 0, k = 0;
    for (var i = 1; i < N; i++) {
      var up = S.h[i] - S.h[i - 1], dn = S.l[i - 1] - S.l[i], t = Math.max(S.h[i] - S.l[i], Math.abs(S.h[i] - S.c[i - 1]), Math.abs(S.l[i] - S.c[i - 1]));
      var p = up > dn && up > 0 ? up : 0, m = dn > up && dn > 0 ? dn : 0;
      if (i <= n) { tr += t; pd += p; md += m; if (i < n) continue; } else { tr = tr - tr / n + t; pd = pd - pd / n + p; md = md - md / n + m; }
      var pdi = tr ? 100 * pd / tr : 0, mdi = tr ? 100 * md / tr : 0, x = pdi + mdi ? 100 * Math.abs(pdi - mdi) / (pdi + mdi) : 0;
      k++; if (k <= n) { dx += x; if (k === n) out[i] = dx / n; } else out[i] = (out[i - 1] * (n - 1) + x) / n;
    }
    return out;
  }
  var REG = { trendMin: 20, rangeMax: 25, on: true };
  /* true when the market regime suits the strategy (trend strategies need a trend, range strategies a range) */
  function regOk(S, i, s) {
    var st = STRATS[SID[s]], a = S.adx ? S.adx[i] : NaN; if (!st || !st.reg || !(a === a)) return true;
    return st.reg === "trend" ? a >= REG.trendMin : a < REG.rangeMax;
  }

  /* ---- Cross-coin signals (pairs and daily relative strength), worked out once over the whole coin list ---- */
  var PAIRS = [["ETH", "BTC"], ["SOL", "AVAX"], ["LTC", "BCH"], ["ARB", "OP"], ["ADA", "DOT"], ["UNI", "AAVE"]];
  var PAIR = { win: 100, z: 2, corr: 0.6, stopA: 2, tpR: 1.5 };
  var XRS = { n: 3, stopA: { "1h": 3, "4h": 1.5, "1d": 1 }, tpR: 1.5 };
  function baseOf(C) { return String(C.coin || C.sym || "").replace(/^B-/, "").replace(/_?USDT$/, ""); }
  function crossPrep(coins) {
    var by = {}; coins.forEach(function (C) { var S = C.S; S.pairSig = {}; S.xrsSig = {}; by[baseOf(C)] = S; });
    /* pairs: z-score of log(A/B) over 100 candles; enter when it first moves beyond 2 while returns are correlated */
    PAIRS.forEach(function (pr) {
      var A = by[pr[0]], B = by[pr[1]]; if (!A || !B) return;
      var mapB = {}; for (var j = 0; j < B.n; j++) mapB[B.t[j]] = j;
      var idx = [], r = [], ra = [], rb = [];
      for (var i = 0; i < A.n; i++) { var jb = mapB[A.t[i]]; if (jb == null) continue; idx.push([i, jb]); r.push(Math.log(A.c[i] / B.c[jb])); }
      for (var k = 1; k < idx.length; k++) { ra[k] = Math.log(A.c[idx[k][0]] / A.c[idx[k - 1][0]]); rb[k] = Math.log(B.c[idx[k][1]] / B.c[idx[k - 1][1]]); }
      var W = PAIR.win, zPrev = 0;
      for (k = W + 1; k < idx.length; k++) {
        var m = 0, v = 0, q; for (q = k - W + 1; q <= k; q++) m += r[q]; m /= W; for (q = k - W + 1; q <= k; q++) v += (r[q] - m) * (r[q] - m); var sd = Math.sqrt(v / W);
        var z = sd > 0 ? (r[k] - m) / sd : 0;
        var ma = 0, mb = 0, sab = 0, saa = 0, sbb = 0; for (q = k - W + 1; q <= k; q++) { ma += ra[q]; mb += rb[q]; } ma /= W; mb /= W;
        for (q = k - W + 1; q <= k; q++) { sab += (ra[q] - ma) * (rb[q] - mb); saa += (ra[q] - ma) * (ra[q] - ma); sbb += (rb[q] - mb) * (rb[q] - mb); }
        var corr = saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
        if (Math.abs(z) >= PAIR.z && Math.abs(zPrev) < PAIR.z && corr >= PAIR.corr) {
          var dA = z > 0 ? -1 : 1; /* A rich vs B: short A, long B */
          A.pairSig[idx[k][0]] = { d: dA, z: z, with: pr[1] }; B.pairSig[idx[k][1]] = { d: -dA, z: -z, with: pr[0] };
        }
        zPrev = z;
      }
    });
    /* daily relative strength: at each UTC day close, buy the 3 biggest 24h losers and short the 3 biggest winners */
    var any = coins[0] && coins[0].S; if (!any) return;
    var ms = any.ms, per = Math.max(1, Math.round(D / ms)), rows = {};
    coins.forEach(function (C) { var S = C.S; for (var i = per; i < S.n; i++) { if ((S.t[i] + ms) % D) continue; (rows[S.t[i]] = rows[S.t[i]] || []).push({ S: S, i: i, r: S.c[i] / S.c[i - per] - 1 }); } });
    Object.keys(rows).forEach(function (t) {
      var L = rows[t]; if (L.length < 2 * XRS.n + 2) return;
      L.sort(function (a, b) { return a.r - b.r; });
      for (var k = 0; k < XRS.n; k++) { L[k].S.xrsSig[L[k].i] = 1; L[L.length - 1 - k].S.xrsSig[L[L.length - 1 - k].i] = -1; }
    });
  }
  function crossSetups(S, i) {
    var out = [], A = S.atr[i]; if (!(A > 0)) return out;
    var p = S.pairSig && S.pairSig[i]; if (p) out.push({ s: "pair", d: p.d, stopA: PAIR.stopA, tpR: PAIR.tpR });
    var x = S.xrsSig && S.xrsSig[i]; if (x) out.push({ s: "xrs", d: x, stopA: XRS.stopA[S.tf.id] || 1.5, tpR: XRS.tpR });
    return out;
  }
  /* ---- Range fade: only in a quiet market (ADX < 20). Candle pokes outside the Bollinger band with RSI stretched,
     closes back inside in the other direction; target the middle band. */
  function rfSetups(S, i) {
    var out = [], c = S.c, A = S.atr[i]; if (!(S.adx && S.adx[i] < 20) || !(A > 0) || !(S.bbU[i] === S.bbU[i])) return out;
    var mid = (S.bbU[i] + S.bbL[i]) / 2, rmin = Math.min(S.rsi[i], S.rsi[i - 1]), rmax = Math.max(S.rsi[i], S.rsi[i - 1]), sa, tr;
    if (S.l[i] <= S.bbL[i] && c[i] > S.bbL[i] && c[i] > S.o[i] && rmin < 35) { sa = structStop(S, i, 1, S.l[i]); if (sa) { tr = (mid - c[i]) / (sa * A); if (tr >= 1) out.push({ s: "rf", d: 1, stopA: sa, tpR: Math.min(3, tr) }); } }
    if (S.h[i] >= S.bbU[i] && c[i] < S.bbU[i] && c[i] < S.o[i] && rmax > 65) { sa = structStop(S, i, -1, S.h[i]); if (sa) { tr = (c[i] - mid) / (sa * A); if (tr >= 1) out.push({ s: "rf", d: -1, stopA: sa, tpR: Math.min(3, tr) }); } }
    return out;
  }
  /* ---- RSI regime (from the "Hilega Milega" video): RSI(9), its 3-EMA and its 21-WMA. Bollinger bandwidth for squeezes. */
  function wma(a, n) { var o = new Float64Array(a.length).fill(NaN), den = n * (n + 1) / 2; for (var i = n - 1; i < a.length; i++) { var s = 0, ok = true; for (var k = 0; k < n; k++) { var v = a[i - k]; if (v !== v) { ok = false; break; } s += v * (n - k); } if (ok) o[i] = s / den; } return o; }
  function hmInd(S) {
    var r = rsi(S.c, 9), first = 0; while (first < r.length && r[first] !== r[first]) first++;
    var g = new Float64Array(S.n).fill(NaN); if (first < S.n) { var e = ema(r.subarray(first), 3); g.set(e, first); }
    S.r9 = r; S.r9g = g; S.r9w = wma(r, 21);
    S.bbw = new Float64Array(S.n).fill(NaN); for (var i = 20; i < S.n; i++) { var m = (S.bbU[i] + S.bbL[i]) / 2; if (m > 0) S.bbw[i] = (S.bbU[i] - S.bbL[i]) / m; }
  }
  /* ---- Sweep + MSS + FVG (from the "Don't sell supply blindly" SMC post) ----
     Higher-timeframe zones (S.x1): supply = last up-candle before a down-candle whose body is >= 1.2 ATR and which
     closes below the prior 5 lows; the zone runs from that up-candle's open to the highest high of the two; it dies when
     a higher-timeframe candle closes above it. Demand mirrors it. On the trading timeframe, an EVENT is: a first trade
     above a confirmed swing high (BSL, pivot of 2 bars each side) inside an active supply zone that closes back below it
     (sweep), then within 8 candles a close below the swing low between the BSL and the sweep, with no new high (MSS).
     The event records the entry zone (largest fair value gap of the drop, else the last up-candle's open-to-high), the
     swept high (stop) and the low the rally started from (sell-side liquidity, the target). Everything is known when it
     is recorded: pivots are used only once confirmed, zones only once their candle has closed. */
  var SMC = { piv: 2, bslAge: 30, mssBars: 8, entryBars: 12, minR: 1.5, maxR: 6, dispA: 1.2, zoneAge: 120 };
  function smcZones(X) {
    var zs = [];
    for (var j = 6; j < X.n; j++) {
      var A = X.atr[j]; if (!(A > 0)) continue;
      for (var d = -1; d <= 1; d += 2) {
        var body = d < 0 ? X.o[j] - X.c[j] : X.c[j] - X.o[j]; if (body < SMC.dispA * A) continue;
        var brk = true; for (var k = j - 5; k < j; k++) if (d < 0 ? X.c[j] >= X.l[k] : X.c[j] <= X.h[k]) { brk = false; break; }
        if (!brk) continue;
        for (var u = j - 1; u >= j - 4; u--) {
          if (d < 0 ? X.c[u] > X.o[u] : X.c[u] < X.o[u]) {
            var top = d < 0 ? Math.max(X.h[u], X.h[j]) : X.o[u], bot = d < 0 ? X.o[u] : Math.min(X.l[u], X.l[j]), inv = Infinity;
            for (var q = j + 1; q < X.n; q++) if (d < 0 ? X.c[q] > top : X.c[q] < bot) { inv = q; break; }
            zs.push({ d: d, top: top, bot: bot, j: j, inv: inv }); break;
          }
        }
      }
    }
    return zs;
  }
  function smcInd(S) {
    var n = S.n, P = SMC.piv, X = S.x1, zs = X && X.n ? smcZones(X) : [], ev = [], k;
    S.smcZ = zs; S.smcEv = ev; S.smcByM = {};
    var ph = new Int8Array(n), pl = new Int8Array(n);
    for (k = P; k < n - P; k++) {
      var isH = true, isL = true;
      for (var q = k - P; q <= k + P; q++) { if (q === k) continue; if (S.h[q] >= S.h[k] && (q > k || S.h[q] > S.h[k])) isH = false; if (S.l[q] <= S.l[k] && (q > k || S.l[q] < S.l[k])) isL = false; }
      if (isH) ph[k] = 1; if (isL) pl[k] = 1;
    }
    function zoneAt(s, d, px, A) {
      var jj = X.map[s]; if (jj < 0) return false;
      for (var z = zs.length - 1; z >= 0; z--) { var Z = zs[z]; if (Z.d !== d || Z.j > jj || Z.inv <= jj || jj - Z.j > SMC.zoneAge) continue; if (d < 0 ? px >= Z.bot && px <= Z.top + A : px <= Z.top && px >= Z.bot - A) return true; }
      return false;
    }
    for (var s = 50; s < n - 1; s++) {
      var A = S.atr[s]; if (!(A > 0)) continue;
      for (var d = -1; d <= 1; d += 2) {
        /* latest swing point already confirmed before the sweep bar (pivot k is known at k + P) */
        var p = -1; for (k = s - 1 - P; k >= s - SMC.bslAge && k >= P; k--) if (d < 0 ? ph[k] : pl[k]) { p = k; break; }
        if (p < 0) continue;
        var lvl = d < 0 ? S.h[p] : S.l[p], first = true;
        for (k = p + 1; k < s; k++) if (d < 0 ? S.h[k] > lvl : S.l[k] < lvl) { first = false; break; }
        if (!first || !(d < 0 ? S.h[s] > lvl && S.c[s] < lvl : S.l[s] < lvl && S.c[s] > lvl)) continue;
        if (!zoneAt(s, d, d < 0 ? S.h[s] : S.l[s], A)) continue;
        var ext = d < 0 ? S.h[s] : S.l[s], sw = d < 0 ? Infinity : -Infinity;
        for (k = p; k <= s; k++) sw = d < 0 ? Math.min(sw, S.l[k]) : Math.max(sw, S.h[k]);
        for (var m = s + 1; m <= s + SMC.mssBars && m < n; m++) {
          if (d < 0 ? S.h[m] > ext : S.l[m] < ext) break; /* new extreme: no shift */
          if (d < 0 ? S.c[m] < sw : S.c[m] > sw) {
            var zt = null, zb = null, best = 0;
            for (k = s + 1; k + 1 <= m; k++) { var g = d < 0 ? S.l[k - 1] - S.h[k + 1] : S.l[k + 1] - S.h[k - 1]; if (g > best) { best = g; zb = d < 0 ? S.h[k + 1] : S.h[k - 1]; zt = d < 0 ? S.l[k - 1] : S.l[k + 1]; } }
            if (zt == null) for (k = s; k >= s - 5 && k >= 0; k--) if (d < 0 ? S.c[k] > S.o[k] : S.c[k] < S.o[k]) { zb = d < 0 ? S.o[k] : S.l[k]; zt = d < 0 ? S.h[k] : S.o[k]; break; }
            if (zt == null) break;
            var ssl = d < 0 ? Infinity : -Infinity; for (k = Math.max(0, p - 40); k <= p; k++) ssl = d < 0 ? Math.min(ssl, S.l[k]) : Math.max(ssl, S.h[k]);
            var e = { d: d, s: s, m: m, zt: zt, zb: zb, ext: ext, ssl: ssl };
            ev.push(e); (S.smcByM[m] = S.smcByM[m] || []).push(e);
            break;
          }
        }
      }
    }
  }
  /* first retrace into the entry zone that closes as a rejection candle, within 12 candles of the shift */
  function smcSetups(S, i) {
    var out = [];
    for (var m = i - 1; m >= i - SMC.entryBars && m >= 0; m--) {
      var L = S.smcByM && S.smcByM[m]; if (!L) continue;
      for (var z = 0; z < L.length; z++) {
        var e = L[z], d = e.d, A = S.atr[i], ok = true;
        var hits = function (k) { return d < 0 ? S.h[k] >= e.zb && S.c[k] < S.o[k] && S.c[k] < e.zt : S.l[k] <= e.zt && S.c[k] > S.o[k] && S.c[k] > e.zb; };
        for (var k = m + 1; k < i; k++) { if (d < 0 ? S.c[k] > e.ext : S.c[k] < e.ext) { ok = false; break; } if (hits(k)) { ok = false; break; } } /* invalidated, or the entry already came */
        if (!ok || !hits(i) || (d < 0 ? S.h[i] >= e.ext : S.l[i] <= e.ext)) continue;
        var sa = structStop(S, i, d, e.ext); if (!sa) continue;
        var tr = d * (e.ssl - S.c[i]) / (sa * A); if (tr < SMC.minR) continue;
        out.push({ s: "smc", d: d, stopA: sa, tpR: Math.min(SMC.maxR, tr) });
      }
    }
    return out;
  }
  function vpPrev(S, i) { var c = S.vpCur[i]; return c > 0 ? S.vp[c - 1] : null; }
  function alignBtc(S, B) { var m = new Int32Array(S.n).fill(-1), j = 0; for (var i = 0; i < S.n; i++) { while (j + 1 < B.n && B.t[j + 1] <= S.t[i]) j++; m[i] = B.t[j] === S.t[i] ? j : -1; } return m; }

  /* ------------------------------------------------------------------ strategies */
  var STRATS = [
    { id: "pull", reg: "trend", name: "Trend pullback", from: "Scalper lab", tpR: 2, hk: "std", note: "EMA50 above EMA200, price dips under EMA20 and closes back above it with a strong candle." },
    { id: "brk", reg: "trend", name: "Donchian breakout", from: "Turtle", tpR: 2, hk: "std", note: "Close beyond the 20-bar high/low. Stop 2 ATR, fixed target 2R." },
    { id: "trend", reg: "trend", name: "Turtle trend ride", from: "Turtle (original exits)", tpR: null, hk: "trend", note: "Same breakout, but no fixed target: exit when price breaks the 10-bar low (long) / high (short). Lets big trends run." },
    { id: "ret", reg: "trend", name: "Breakout retest", from: "Turtle 4H retest", tpR: 2, hk: "std", note: "Breakout, then within 6 bars price returns to the level, holds it and closes back in the breakout direction." },
    { id: "rsi", reg: "trend", name: "RSI dip in trend", from: "Scalper lab", tpR: 1, hk: "rsi", note: "RSI under 30 above EMA200 (long), over 70 below it (short). Stop 2 ATR." },
    { id: "prime", name: "Prime Swing", from: "Prime Swing Pro video", tpR: null, hk: "prime", exit: "prime", note: "Adaptive baseline with an ATR band. Fires only when the candle closes outside the band, the baseline is unusually steep and price is far from it. Takes 25% off at 2/4/6 ATR and on overheating, exits on the opposite signal or back below entry after TP3. Hard stop 4 ATR." },
    { id: "vap", reg: "range", name: "Value area reversion", from: "Volume profile video", tpR: null, hk: "std", note: "Range trade. Price pokes past last period's value area high (low), closes back inside with a candle against the poke: sell (buy) toward the point of control. Stop just past the candle's wick. Target = POC, at least 1R away." },
    { id: "rsir", reg: "trend", name: "RSI regime continuation", from: "Hilega Milega video", tpR: null, hk: "std", note: "RSI(9)'s 21-WMA stays above 50 (below for shorts) through a pullback in which RSI(9) dipped under 50; RSI(9) then crosses back over its WMA with a candle in the trend direction. Stop under the pullback low. Target just past the previous 20-bar high (the video's 'the high will break'), at least 1R." },
    { id: "sqz", reg: "trend", name: "Squeeze breakout", from: "Bollinger squeeze (Hilega Milega video) + breakout", tpR: 2, hk: "std", note: "Bollinger bands were in their tightest 20% of recent widths within the last 3 candles; the candle closes outside the band with RSI(9) on the same side of 50 and volume at least 1.2x average. Stop just past the middle band. Target 2R." },
    { id: "sweep", reg: "range", name: "Liquidity sweep reversal", from: "Stop-hunt / swing failure pattern", tpR: null, hk: "rsi", note: "Price runs past the 20-bar high (low), where stops sit, but closes back inside with a candle against the run and a wick of at least half the candle. Fade it: stop just past the wick, target the middle of the 20-bar range (at least 1R)." },
    { id: "smc", name: "Sweep + MSS + FVG", from: "SMC post (supply/demand, sweep, structure shift, FVG)", tpR: null, hk: "std", note: "Inside a higher-timeframe supply (demand) zone, price sweeps a swing high (low) and closes back, then breaks the swing low (high) within 8 candles. Enter on the first retrace into the fair value gap (or order block) that closes as a rejection candle. Stop past the swept extreme; target the low (high) the move started from, at least 1.5R." },
    { id: "poc", reg: "trend", name: "POC pullback", from: "Volume profile spec (POC pullback)", tpR: null, hk: "poc", exit: "half", note: "In a trend (EMA50 above EMA200, close above EMA200), the last 50 candles were an up-leg and price traded at the value-area high within the last 10 candles. The candle dips to the 50-candle point of control, closes back above it as an up-candle and stays above the value-area low. Stop 0.25 ATR under the lowest low of the last 3 candles. Half off at the value-area high, rest at the 50-candle high; close anything left after 30 candles. Shorts mirror it. The profile is built from candle ranges, not lower-timeframe data." },
    { id: "pocd", reg: "trend", name: "POC pullback + demand", from: "Volume profile spec, variant B", tpR: null, hk: "poc", exit: "half", note: "Same setup, but only when a swing low (high for shorts) of the last 50 candles sits at the point of control (within 0.5 ATR). Stop goes under that swing low if it is lower than the normal stop." },
    { id: "lpv", reg: "range", name: "Liquidity pivot", from: "Liquidity pivot video (Doug)", tpR: null, hk: "std", note: "A fast run (at least 2 ATR within 3 candles) into a level price has turned at before (2 or more swing lows or highs within 0.3 ATR in the last 100 candles). A rejection candle with a wick of at least half its range, then the first later candle (within 3) that closes beyond it confirms. Stop just past the extreme; target where the run started, at least 1.5R. The older Liquidity sweep reversal enters on the sweep candle itself, with no speed, level or confirmation rule." },
    { id: "rf", name: "Range fade", from: "Range trading (Bollinger + RSI, ADX filter)", tpR: null, hk: "std", reg: "range", note: "Only when the market is quiet (ADX under 20). The candle pokes outside the Bollinger band with RSI stretched (under 35 / over 65) and closes back inside as a candle the other way. Stop just past the wick; target the middle band, at least 1R." },
    { id: "pair", name: "Pairs trade", from: "Statistical arbitrage", tpR: 1.5, hk: "std", note: "Pairs ETH/BTC, SOL/AVAX, LTC/BCH, ARB/OP, ADA/DOT, UNI/AAVE. When the price ratio moves 2 standard deviations from its 100-candle average while the two coins still move together (correlation 0.6+), short the expensive one and buy the cheap one. Each side is a separate trade: stop 2 ATR, target 1.5R. Take both sides, or neither." },
    { id: "xrs", name: "Daily reversal (relative strength)", from: "Cross-sectional short-term reversal", tpR: 1.5, hk: "day", note: "At each UTC day close, buy the 3 coins that fell most over the last 24 hours and short the 3 that rose most. Stop about a day's range (3 ATR on 1h, 1.5 on 4h), target 1.5R, close after one day. Roughly market-neutral when all 6 are taken." },
    { id: "tpb", reg: "trend", name: "Higher-TF trend pullback", from: "Turtle pullback + Scalper trend filter", tpR: 2, hk: "std", note: "Next timeframe up is trending, price touches EMA20 with RSI cooled to 35-50, then a trigger candle." }
  ];
  var SID = {}; STRATS.forEach(function (s, k) { SID[s.id] = k; });
  var WARM = 230;
  function holdOf(S, s) { return S.tf.hold[STRATS[SID[s]].hk]; }
  /* Entry/exit settings for one strategy: cfg.tune[s] (adopted after the lab proved it) then cfg.var (a lab experiment).
     Prime keeps its own stop and take-profit scheme; only hold and entry can change for it. */
  function knobs(cfg, s) {
    var k = { stopK: 1, tpK: 1, holdK: 1, entryMode: cfg.entryMode || "market" }, t = cfg.tune && cfg.tune[s], v = cfg.var;
    [t, v].forEach(function (o) { if (!o) return; for (var x in o) if (o[x] != null && x in k) k[x] = o[x]; });
    if (s === "prime") { k.stopK = 1; k.tpK = 1; }
    return k;
  }

  function structStop(S, i, d, ext) {
    var A = S.atr[i], sl = ext - d * 0.1 * A, dist = d * (S.c[i] - sl);
    if (dist < 0.5 * A) dist = 0.5 * A;
    if (dist > 3 * A) return null;
    return dist / A;
  }
  function setupsAt(S, i, st) {
    var out = [], A = S.atr[i]; if (i < WARM || !(A > 0)) return out;
    var c = S.c, o = S.o, up = S.e50[i] > S.e200[i] && c[i] > S.e200[i], dn = S.e50[i] < S.e200[i] && c[i] < S.e200[i], k, sa;
    if (up && c[i - 1] < S.e20[i - 1] && c[i] > S.e20[i] && c[i] > o[i]) out.push({ s: "pull", d: 1, stopA: 1.5 });
    if (dn && c[i - 1] > S.e20[i - 1] && c[i] < S.e20[i] && c[i] < o[i]) out.push({ s: "pull", d: -1, stopA: 1.5 });
    var bu = c[i] > S.hi20[i] && c[i - 1] <= S.hi20[i - 1], bd = c[i] < S.lo20[i] && c[i - 1] >= S.lo20[i - 1];
    if (bu) { out.push({ s: "brk", d: 1, stopA: 2 }); out.push({ s: "trend", d: 1, stopA: 2 }); }
    if (bd) { out.push({ s: "brk", d: -1, stopA: 2 }); out.push({ s: "trend", d: -1, stopA: 2 }); }
    if (c[i] > S.e200[i] && S.rsi[i] < 30 && S.rsi[i - 1] >= 30) out.push({ s: "rsi", d: 1, stopA: 2 });
    if (c[i] < S.e200[i] && S.rsi[i] > 70 && S.rsi[i - 1] <= 70) out.push({ s: "rsi", d: -1, stopA: 2 });
    for (var d = -1; d <= 1; d += 2) {
      for (var b = i - 1; b >= i - 6; b--) {
        var L = d > 0 ? S.hi20[b] : S.lo20[b];
        if (!(d * (c[b] - L) > 0 && d * (c[b - 1] - (d > 0 ? S.hi20[b - 1] : S.lo20[b - 1])) <= 0)) continue;
        var ok = true; for (k = b + 1; k < i; k++) if (d * (c[k] - L) < -0.5 * A) { ok = false; break; }
        if (!ok) break;
        var touch = d > 0 ? S.l[i] <= L + 0.25 * A : S.h[i] >= L - 0.25 * A;
        if (touch && d * (c[i] - L) > 0 && d * (c[i] - o[i]) > 0) { sa = structStop(S, i, d, d > 0 ? S.l[i] : S.h[i]); if (sa) out.push({ s: "ret", d: d, stopA: sa }); }
        break;
      }
    }
    var X = S.x1, j = X.map[i];
    if (j >= 30) {
      var sl4 = (X.e20[j] - X.e20[j - 5]) / X.e20[j], dir = c[i] > X.e20[j] && X.e20[j] > X.e50[j] && sl4 > 0 ? 1 : c[i] < X.e20[j] && X.e20[j] < X.e50[j] && sl4 < 0 ? -1 : 0;
      if (dir) {
        var touched = false, rmin = 100, rmax = 0, ex = dir > 0 ? Infinity : -Infinity;
        for (k = i - 5; k <= i; k++) { if (dir > 0 ? S.l[k] <= S.e20[k] + 0.2 * A : S.h[k] >= S.e20[k] - 0.2 * A) touched = true; rmin = Math.min(rmin, S.rsi[k]); rmax = Math.max(rmax, S.rsi[k]); ex = dir > 0 ? Math.min(ex, S.l[k]) : Math.max(ex, S.h[k]); }
        var cooled = dir > 0 ? rmin >= 35 && rmin <= 50 : rmax >= 50 && rmax <= 65;
        var trig = dir > 0 ? c[i] > S.e20[i] && c[i] > o[i] && c[i] > c[i - 1] : c[i] < S.e20[i] && c[i] < o[i] && c[i] < c[i - 1];
        if (touched && cooled && trig) { sa = structStop(S, i, dir, ex); if (sa) out.push({ s: "tpb", d: dir, stopA: sa }); }
      }
    }
    if (S.psig && S.psig[i]) out.push({ s: "prime", d: S.psig[i], stopA: PR.stopA });
    /* squeeze breakout */
    if (S.bbw && S.bbw[i] === S.bbw[i] && S.r9 && S.vavg[i] > 0) {
      var sq = false, T0 = S.tf ? S.tf.rank : 180, lo3 = Math.max(20, i - T0);
      for (var q3 = i - 3; q3 < i && !sq; q3++) { if (!(S.bbw[q3] === S.bbw[q3])) continue; var nb3 = 0, nt3 = 0; for (var k3 = lo3; k3 < q3; k3++) if (S.bbw[k3] === S.bbw[k3]) { nt3++; if (S.bbw[k3] < S.bbw[q3]) nb3++; } if (nt3 >= 50 && nb3 / nt3 <= 0.2) sq = true; }
      if (sq && S.v[i] >= 1.2 * S.vavg[i]) {
        var mid = (S.bbU[i] + S.bbL[i]) / 2;
        if (c[i] > S.bbU[i] && S.r9[i] > 50) { sa = structStop(S, i, 1, mid); if (sa) out.push({ s: "sqz", d: 1, stopA: sa }); }
        if (c[i] < S.bbL[i] && S.r9[i] < 50) { sa = structStop(S, i, -1, mid); if (sa) out.push({ s: "sqz", d: -1, stopA: sa }); }
      }
    }
    if (S.smcByM) smcSetups(S, i).forEach(function (x) { out.push(x); });
    if (S.pocP) pocSetups(S, i).forEach(function (x) { out.push(x); });
    if (S.lpL) lpvSetups(S, i).forEach(function (x) { out.push(x); });
    if (S.adx) rfSetups(S, i).forEach(function (x) { out.push(x); });
    if (S.pairSig || S.xrsSig) crossSetups(S, i).forEach(function (x) { out.push(x); });
    /* liquidity sweep reversal */
    var rg = S.h[i] - S.l[i];
    if (rg > 0 && S.hi20[i] === S.hi20[i]) {
      var midR = (S.hi20[i] + S.lo20[i]) / 2, sw;
      if (S.h[i] > S.hi20[i] && c[i] < S.hi20[i] && c[i] < o[i] && (S.h[i] - Math.max(o[i], c[i])) >= 0.5 * rg) { sa = structStop(S, i, -1, S.h[i]); if (sa) { sw = (c[i] - midR) / (sa * A); if (sw >= 1) out.push({ s: "sweep", d: -1, stopA: sa, tpR: Math.min(4, sw) }); } }
      if (S.l[i] < S.lo20[i] && c[i] > S.lo20[i] && c[i] > o[i] && (Math.min(o[i], c[i]) - S.l[i]) >= 0.5 * rg) { sa = structStop(S, i, 1, S.l[i]); if (sa) { sw = (midR - c[i]) / (sa * A); if (sw >= 1) out.push({ s: "sweep", d: 1, stopA: sa, tpR: Math.min(4, sw) }); } }
    }
    if (S.r9w && S.r9w[i - 8] === S.r9w[i - 8]) {
      for (var hd = -1; hd <= 1; hd += 2) {
        var wOk = true, dipped = false, ext2 = hd > 0 ? Infinity : -Infinity;
        for (k = i - 8; k <= i; k++) { if (hd * (S.r9w[k] - 50) <= 0) { wOk = false; break; } if (k < i && hd * (S.r9[k] - 50) < 0) dipped = true; ext2 = hd > 0 ? Math.min(ext2, S.l[k]) : Math.max(ext2, S.h[k]); }
        var cross = hd * (S.r9[i] - S.r9w[i]) > 0 && hd * (S.r9[i - 1] - S.r9w[i - 1]) <= 0 && hd * (S.r9g[i] - 50) > 0 && hd * (c[i] - o[i]) > 0;
        if (wOk && dipped && cross) {
          var sa2 = structStop(S, i, hd, ext2);
          if (sa2) { var lvl = hd > 0 ? S.hi20[i] + 0.25 * A : S.lo20[i] - 0.25 * A, tr2 = hd * (lvl - c[i]) / (sa2 * A); out.push({ s: "rsir", d: hd, stopA: sa2, tpR: Math.min(4, Math.max(1, tr2)) }); }
        }
      }
    }
    var pv = S.vp ? vpPrev(S, i) : null;
    if (pv && pv.prof) {
      var V = pv.prof, tr;
      if (S.h[i] >= V.vah && c[i] < V.vah && c[i] > V.poc && c[i] < o[i]) { sa = structStop(S, i, -1, S.h[i]); if (sa) { tr = (c[i] - V.poc) / (sa * A); if (tr >= 1) out.push({ s: "vap", d: -1, stopA: sa, tpR: Math.min(tr, 4) }); } }
      if (S.l[i] <= V.val && c[i] > V.val && c[i] < V.poc && c[i] > o[i]) { sa = structStop(S, i, 1, S.l[i]); if (sa) { tr = (V.poc - c[i]) / (sa * A); if (tr >= 1) out.push({ s: "vap", d: 1, stopA: sa, tpR: Math.min(tr, 4) }); } }
    }
    if (st) out = out.filter(function (x) { return st[x.s] !== false; });
    if (REG.on) out = out.filter(function (x) { return regOk(S, i, x.s); });
    return out;
  }

  /* ------------------------------------------------------------------ fill and carry contract */
  function fillAt(S, i, d, mode) {
    if (i + 1 >= S.n) return null;
    var o1 = S.o[i + 1];
    if (mode === "limit") { var px = S.c[i]; if (!(d > 0 ? S.l[i + 1] <= px : S.h[i + 1] >= px)) return { missed: true }; return { e: d > 0 ? Math.min(px, o1) : Math.max(px, o1), j: i + 1 }; }
    if (mode === "pull") { /* limit 0.25 ATR better than the signal close, valid for 2 candles */
      var pp = S.c[i] - d * 0.25 * S.atr[i];
      for (var j = i + 1; j <= i + 2 && j < S.n; j++) if (d > 0 ? S.l[j] <= pp : S.h[j] >= pp) return { e: d > 0 ? Math.min(pp, S.o[j]) : Math.max(pp, S.o[j]), j: j };
      return i + 2 < S.n ? { missed: true } : null;
    }
    return { e: o1, j: i + 1 };
  }
  /* Funding paid (+) or received (-) in R between t0 and t1: each settlement costs dir * rate * entry / stopDistance,
     times the share of the position still held. Without funding history: 0.01% per 8h charged to either side. */
  var CARRY = { rate: 0.0001, every: 8 * H };
  function carryWindow(S, d, e, dist, t0, t1, remAt) {
    var k = e / dist, tot = 0, F = S.fev, t;
    var hasF = F && F.length && F[F.length - 1].t >= t0, f0 = hasF ? F[0].t : Infinity;
    /* part of the trade before the recorded funding history starts: flat default rate */
    for (t = Math.floor(t0 / CARRY.every) * CARRY.every + CARRY.every; t <= t1 && t < f0; t += CARRY.every) tot += CARRY.rate * k * (remAt ? remAt(t) : 1);
    if (hasF) {
      var lo = 0, hi = F.length; while (lo < hi) { var m = (lo + hi) >> 1; if (F[m].t <= t0) lo = m + 1; else hi = m; }
      for (var q = lo; q < F.length && F[q].t <= t1; q++) tot += d * F[q].v * k * (remAt ? remAt(F[q].t) : 1);
    }
    return tot;
  }
  function remFromParts(S, parts) { return parts && parts.length ? function (t) { var r = 1; for (var q = 0; q < parts.length; q++) if (S.t[parts[q].j] + S.ms <= t) r -= parts[q].fr; return Math.max(0, r); } : null; }

  /* ------------------------------------------------------------------ outcome */
  /* Bar-by-bar exit check from bar `from` (entry bar). Fixed target: stop checked before target. Trailing: stop = max(initial, 10-bar low). */
  function walkExit(S, from, d, e, sl, tp, hold, kind, tp1) {
    if (kind === "prime") return primeExit(S, from, d, e, sl, hold);
    if (kind === "half") return halfExit(S, from, d, e, sl, tp1, tp, hold);
    for (var j = from; j < S.n && j < from + hold; j++) {
      var lvl = sl; if (tp == null && !isNaN(S.lo10[j])) lvl = d > 0 ? Math.max(sl, S.lo10[j]) : Math.min(sl, S.hi10[j]);
      if (j > from) {
        if (d > 0 ? S.o[j] <= lvl : S.o[j] >= lvl) return { ex: S.o[j], why: lvl === sl ? "SL" : "TRAIL", j: j };
        if (tp != null && (d > 0 ? S.o[j] >= tp : S.o[j] <= tp)) return { ex: S.o[j], why: "TP", j: j };
      }
      if (d > 0 ? S.l[j] <= lvl : S.h[j] >= lvl) return { ex: lvl, why: lvl === sl ? "SL" : "TRAIL", j: j };
      if (tp != null && (d > 0 ? S.h[j] >= tp : S.l[j] <= tp)) return { ex: tp, why: "TP", j: j };
    }
    if (from + hold - 1 < S.n) { j = from + hold - 1; return { ex: S.c[j], why: "TIME", j: j }; }
    return null;
  }
  /* research switches (lab only): cap every strategy's profit target at a fixed % of the entry price, and/or put every
     stop at a fixed % from the entry price; null = off */
  var FIX = { tpPct: null, slPct: null };
  function simulate(S, i, d, s, stopA, costPct, tpRo, mode, holdO, tp1Ro) {
    var fl = fillAt(S, i, d, mode); if (!fl) return null; if (fl.missed) return { missed: true, xi: i + 1 };
    var j0 = fl.j || i + 1;
    var st = STRATS[SID[s]], tR = tpRo || st.tpR, e = fl.e, dist = FIX.slPct ? e * FIX.slPct / 100 : stopA * S.atr[i], sl = e - d * dist, tp = tR ? e + d * tR * dist : null, costR = costPct / 100 * e / dist;
    var tp1 = st.exit === "half" && tp1Ro ? e + d * tp1Ro * dist : null, kind = st.exit;
    if (FIX.tpPct) { var cap = e * FIX.tpPct / 100; tp = e + d * (tp != null ? Math.min(Math.abs(tp - e), cap) : cap); tp1 = null; kind = "fixed"; }
    var x = walkExit(S, j0, d, e, sl, tp, holdO || holdOf(S, s), kind, tp1);
    if (!x) return { entry: e, sl: sl, tp: tp, tp1: tp1, dist: dist, costR: costR, why: "open", xi: S.n - 1, y: null };
    var carry = carryWindow(S, d, e, dist, S.t[j0], S.t[x.j] + S.ms, remFromParts(S, x.parts));
    var R = d * (x.ex - e) / dist - costR - carry;
    return { entry: e, sl: sl, tp: tp, tp1: tp1, dist: dist, costR: costR, carryR: carry, parts: x.parts, why: x.why, tps: x.tps, xi: x.j, xt: S.t[x.j] + S.ms, R: R, y: tp != null && st.exit !== "half" ? (x.why === "TP" ? 1 : 0) : (R > 0 ? 1 : 0) };
  }

  /* ------------------------------------------------------------------ features */
  var NBASE = 40, NF = NBASE + STRATS.length;
  function fnames(tf) {
    var T = TF[tf || "1h"];
    return ["Trend (EMA20-50)", "Distance from EMA200", "EMA50 slope", T.hn[0] + " trend", T.hn[1] + " trend", "BTC " + T.hn[0].toLowerCase() + " trend", "BTC last " + T.shN, "RSI room",
      "Volatility (ATR %)", "Volatility vs recent", "Volume vs average", "Stretch from EMA20", "Signal candle", "Last " + T.shN + " move", "Last " + T.lgN + " move",
      "Cost vs stop", "Stop width", "Long side", "Funding rate (crowding)", "Funding, 3-day average", "Open interest change " + T.shN, "Open interest change " + T.lgN, "Open interest backs the move", "Position vs last value area", "Inside last value area", "Distance from developing POC", "Room to nearest naked POC", "Value area width", "Bollinger squeeze (width vs recent)", "RSI(9) regime (21-WMA vs 50)", "Other strategies agreeing (last 3 candles)", "Other strategies disagreeing (last 3 candles)", "POC pullback: distance from POC", "POC pullback: value-area width", "POC pullback: POC position in range", "POC pullback: trigger volume", "POC pullback: risk in ATR", "POC pullback: reward to TP2", "POC pullback: candles since value-area edge", "Trend strength (ADX)"]
      .concat(STRATS.map(function (s) { return "Strategy: " + s.name; }));
  }
  function clip(x, a) { return x > a ? a : x < -a ? -a : (x === x ? x : 0); }
  /* Confluence: distinct OTHER strategies that fired on this coin in the last 3 candles, same / opposite direction. */
  function confAt(S, i, d, s, strats, cache) {
    var same = {}, opp = {};
    for (var k = Math.max(WARM, i - 2); k <= i; k++) { var L = cache && cache[k] || setupsAt(S, k, strats); if (cache) cache[k] = L; L.forEach(function (u) { var fu = u.s === "pocd" ? "poc" : u.s; if (fu === (s === "pocd" ? "poc" : s)) return; if (u.d === d) same[fu] = 1; else opp[fu] = 1; }); } /* the two POC variants count as one strategy */
    return { same: Object.keys(same).length, opp: Object.keys(opp).length };
  }
  function features(S, i, d, s, stopA, costR, B, bm, conf) {
    var T = S.tf, A = S.atr[i], c = S.c, f = new Float64Array(NF), X = S.x1, j = X.map[i], Y = S.x2, q = Y.map[i];
    if (j < 30 || q < 12 || i < T.lg) return null;
    var atrp = A / c[i] * 100;
    f[0] = clip(d * (S.e20[i] - S.e50[i]) / A, 6);
    f[1] = clip(d * (c[i] - S.e200[i]) / A, 15);
    f[2] = clip(d * (S.e50[i] - S.e50[i - 10]) / A, 4);
    f[3] = clip(d * (X.e20[j] - X.e50[j]) / X.atr[j], 6);
    f[4] = clip(d * (c[i] - Y.e20[q]) / Y.atr[q], 6);
    var bi = B && bm ? bm[i] : -1;
    if (bi >= 0 && B.x1.map[bi] >= 30) { var bj = B.x1.map[bi]; f[5] = clip(d * (B.x1.e20[bj] - B.x1.e50[bj]) / B.x1.atr[bj], 6); f[6] = bi >= T.sh ? clip(d * (B.c[bi] / B.c[bi - T.sh] - 1) * 100, 30) : 0; }
    f[7] = d > 0 ? S.rsi[i] : 100 - S.rsi[i];
    f[8] = Math.log(atrp);
    var lo = Math.max(1, i - T.rank), below = 0; for (var k = lo; k < i; k++) if (S.atr[k] / c[k] * 100 < atrp) below++; f[9] = below / (i - lo);
    f[10] = clip(Math.log((S.v[i] + 1e-9) / (S.vavg[i] + 1e-9)), 3);
    f[11] = clip(d * (c[i] - S.e20[i]) / A, 6);
    f[12] = clip(d * (c[i] - S.o[i]) / A, 4);
    var rs = d * (c[i] / c[i - T.sh] - 1) * 100;
    f[13] = clip(rs / atrp, 15);
    f[14] = clip(d * (c[i] / c[i - T.lg] - 1) * 100 / atrp, 40);
    f[15] = clip(costR, 2);
    f[16] = stopA;
    f[17] = d > 0 ? 1 : 0;
    /* funding in basis points; signed so positive = the crowd is on the SAME side as this trade */
    if (S.fund[i] === S.fund[i]) f[18] = clip(d * S.fund[i] * 1e4, 30);
    if (S.fund3[i] === S.fund3[i]) f[19] = clip(d * S.fund3[i] * 1e4, 30);
    if (S.oi[i] > 0 && S.oi[i - T.sh] > 0) f[20] = clip((S.oi[i] / S.oi[i - T.sh] - 1) * 100, 60);
    if (S.oi[i] > 0 && S.oi[i - T.lg] > 0) f[21] = clip((S.oi[i] / S.oi[i - T.lg] - 1) * 100, 100);
    f[22] = (rs > 0 ? 1 : -1) * f[20];
    /* volume profile: last completed period, the developing one, and untouched (naked) POCs */
    var pv = S.vp ? vpPrev(S, i) : null;
    if (pv && pv.prof) {
      var V = pv.prof, wd = V.vah - V.val || A;
      f[23] = clip(d * (c[i] - V.poc) / wd, 5);
      f[24] = c[i] >= V.val && c[i] <= V.vah ? 1 : 0;
      f[27] = clip(Math.log(wd / A), 4);
      var room = 20, cp = S.vpCur[i];
      for (var q = cp - 1; q >= Math.max(0, cp - 20); q--) { var Q = S.vp[q]; if (!Q.prof || Q.touch <= i) continue; var dd = d * (Q.prof.poc - c[i]) / A; if (dd > 0 && dd < room) room = dd; }
      f[26] = room;
      var cq = S.vp[S.vpCur[i]]; if (i - cq.a >= 2) { var dv = profileOf(S, cq.a, i); if (dv) f[25] = clip(d * (c[i] - dv.poc) / A, 10); }
    }
    if (S.bbw && S.bbw[i] === S.bbw[i]) { var lo2 = Math.max(20, i - T.rank), nb = 0, nt = 0; for (var k2 = lo2; k2 < i; k2++) if (S.bbw[k2] === S.bbw[k2]) { nt++; if (S.bbw[k2] < S.bbw[i]) nb++; } f[28] = nt ? nb / nt : 0.5; }
    if (S.r9w && S.r9w[i] === S.r9w[i]) f[29] = clip(d * (S.r9w[i] - 50) / 10, 5);
    if (!conf) conf = confAt(S, i, d, s, null, null);
    f[30] = Math.min(4, conf.same); f[31] = Math.min(4, conf.opp);
    f[39] = S.adx && S.adx[i] === S.adx[i] ? S.adx[i] / 50 : 0.5;
    /* POC pullback features: only for the two POC strategies, 0 for the rest */
    if (s === "poc" || s === "pocd") {
      var PL = pocLevels(S, i, d);
      if (PL) {
        var PP = PL.P, pos = (PP.poc - PP.lo) / (PP.hi - PP.lo), vm = 0; for (var vq = i - 20; vq < i; vq++) vm += S.v[vq]; vm /= 20;
        f[32] = clip(Math.abs(c[i] - PP.poc) / A, 5); f[33] = clip((PP.vah - PP.val) / c[i] * 100, 30); f[34] = d > 0 ? pos : 1 - pos;
        f[35] = vm > 0 ? clip(S.v[i] / vm, 6) : 1; f[36] = stopA; f[37] = clip(d * (PL.tp2 - c[i]) / (stopA * A), 12); f[38] = i - PL.reached;
      }
    }
    f[NBASE + SID[s]] = 1;
    return f;
  }

  /* ------------------------------------------------------------------ dataset */
  function buildRows(coins, B, cfg) {
    var rows = [], costPct = 2 * cfg.fee + cfg.slip, missed = 0, filled = 0;
    REG.on = cfg.regime !== false; crossPrep(coins);
    coins.forEach(function (C) {
      var S = C.S, bm = B ? alignBtc(S, B) : null, busy = {}, cache = {};
      for (var i = WARM; i < S.n - 1; i++) {
        var list = cache[i] || setupsAt(S, i, cfg.strats); cache[i] = list; delete cache[i - 4];
        for (var z = 0; z < list.length; z++) {
          var u = list[z];
          if (busy[u.s] != null && i < busy[u.s]) continue; /* the bar an old trade exits on may open the next (Prime flips) */
          var kb = knobs(cfg, u.s), st0 = STRATS[SID[u.s]], tR0 = u.tpR || st0.tpR, sA = u.stopA * kb.stopK, tRk = tR0 ? Math.max(0.5, tR0 * kb.tpK * u.stopA / sA) : null;
          var t1k = u.tp1R ? Math.min(tRk, Math.max(0.25, u.tp1R * kb.tpK * u.stopA / sA)) : null;
          var o = simulate(S, i, u.d, u.s, sA, costPct, tRk, kb.entryMode, Math.max(2, Math.round(holdOf(S, u.s) * kb.holdK)), t1k); if (!o) continue;
          if (o.missed) { missed++; continue; } /* limit order never filled: no trade */
          filled++;
          if (o.costR > (cfg.maxCostR || 0.25)) continue; /* stop too tight: fees alone would eat over a quarter of a risk unit */
          var f = features(S, i, u.d, u.s, sA, o.costR, B, bm, confAt(S, i, u.d, u.s, cfg.strats, cache)); if (!f) continue;
          busy[u.s] = o.xi;
          if (o.y === null) continue;
          rows.push({ sym: C.sym, s: u.s, d: u.d, i: i, t: S.t[i] + S.ms, f: f, o: o });
        }
      }
    });
    rows.sort(function (a, b) { return a.t - b.t; });
    rows.missed = missed; rows.filled = filled; rows.carry = rows.length ? avg(rows.map(function (r) { return r.o.carryR || 0; })) : 0;
    return rows;
  }

  /* ------------------------------------------------------------------ model */
  function solve(M, v) {
    var n = v.length, i, j, k;
    for (i = 0; i < n; i++) {
      var p = i; for (j = i + 1; j < n; j++) if (Math.abs(M[j][i]) > Math.abs(M[p][i])) p = j;
      var tm = M[i]; M[i] = M[p]; M[p] = tm; var tv = v[i]; v[i] = v[p]; v[p] = tv;
      var piv = M[i][i] || 1e-12;
      for (j = i + 1; j < n; j++) { var r = M[j][i] / piv; if (!r) continue; for (k = i; k < n; k++) M[j][k] -= r * M[i][k]; v[j] -= r * v[i]; }
    }
    var x = new Float64Array(n);
    for (i = n - 1; i >= 0; i--) { var s = v[i]; for (j = i + 1; j < n; j++) s -= M[i][j] * x[j]; x[i] = s / (M[i][i] || 1e-12); }
    return x;
  }
  function sigm(z) { return z > 30 ? 1 : z < -30 ? 0 : 1 / (1 + Math.exp(-z)); }
  function avg(a) { return a.length ? a.reduce(function (x, y) { return x + y; }, 0) / a.length : 0; }
  function fitLR(X, y, lambda, sw) {
    var n = X.length, p = X[0].length, P = p + 1, mu = new Float64Array(p), sd = new Float64Array(p), i, j, k;
    for (i = 0; i < n; i++) for (j = 0; j < p; j++) mu[j] += X[i][j] / n;
    for (i = 0; i < n; i++) for (j = 0; j < p; j++) sd[j] += (X[i][j] - mu[j]) * (X[i][j] - mu[j]) / n;
    for (j = 0; j < p; j++) sd[j] = Math.sqrt(sd[j]) || 1;
    var Z = X.map(function (r) { var z = new Float64Array(P); z[0] = 1; for (var j = 0; j < p; j++) z[j + 1] = (r[j] - mu[j]) / sd[j]; return z; });
    var w = new Float64Array(P), yb = avg(y); w[0] = Math.log((yb + 1e-3) / (1 - yb + 1e-3));
    for (var it = 0; it < 30; it++) {
      var g = new Float64Array(P), Hm = []; for (j = 0; j < P; j++) Hm.push(new Float64Array(P));
      for (i = 0; i < n; i++) {
        var z = Z[i], s = 0; for (j = 0; j < P; j++) s += w[j] * z[j];
        var q = sw ? sw[i] : 1, pr = sigm(s), wt = q * Math.max(pr * (1 - pr), 1e-6), e = q * (pr - y[i]);
        for (j = 0; j < P; j++) { g[j] += e * z[j]; var a = wt * z[j]; if (!a) continue; for (k = j; k < P; k++) Hm[j][k] += a * z[k]; }
      }
      for (j = 0; j < P; j++) { for (k = 0; k < j; k++) Hm[j][k] = Hm[k][j]; if (j) { g[j] += lambda * w[j]; Hm[j][j] += lambda; } else Hm[j][j] += 1e-6; }
      var step = solve(Hm, g), mx = 0; for (j = 0; j < P; j++) { w[j] -= step[j]; mx = Math.max(mx, Math.abs(step[j])); }
      if (mx < 1e-7) break;
    }
    return { w: w, mu: mu, sd: sd };
  }
  function lrLogit(m, f) { var s = m.w[0]; for (var j = 0; j < f.length; j++) s += m.w[j + 1] * (f[j] - m.mu[j]) / m.sd[j]; return s; }
  function fitPlatt(z, y) {
    var a = 1, b = 0;
    for (var it = 0; it < 50; it++) {
      var ga = 0, gb = 0, haa = 1e-6, hab = 0, hbb = 1e-6;
      for (var i = 0; i < z.length; i++) { var p = sigm(a * z[i] + b), e = p - y[i], w = Math.max(p * (1 - p), 1e-6); ga += e * z[i]; gb += e; haa += w * z[i] * z[i]; hab += w * z[i]; hbb += w; }
      ga += 0.01 * (a - 1); haa += 0.01;
      var det = haa * hbb - hab * hab; if (!det) break;
      var da = (hbb * ga - hab * gb) / det, db = (haa * gb - hab * ga) / det; a -= da; b -= db;
      if (Math.abs(da) + Math.abs(db) < 1e-8) break;
    }
    if (!(a > 0)) { a = 0; b = Math.log((avg(y) + 1e-3) / (1 - avg(y) + 1e-3)); }
    return { a: a, b: b };
  }
  /* inner 75% for weights, last 25% for calibration (embargoed). Also each strategy's base rate and real average win / loss. */
  function fitPipeline(rows, cfg) {
    var cut = Math.floor(rows.length * 0.75), tCal = rows[cut].t;
    var tr = rows.slice(0, cut).filter(function (r) { return r.o.xt <= tCal; }), ca = rows.slice(cut);
    /* continuous learning: newer setups count more (half-life in days; 0 = all equal) */
    var hl = (cfg.halfLife || 0) * D, tEnd = tr.length ? tr[tr.length - 1].t : 0, sw = null;
    if (hl > 0) { sw = tr.map(function (r) { return Math.pow(0.5, (tEnd - r.t) / hl); }); var mw = avg(sw); sw = sw.map(function (x) { return x / mw; }); }
    var m = fitLR(tr.map(function (r) { return r.f; }), tr.map(function (r) { return r.o.y; }), cfg.lambda || 8, sw);
    var pl = fitPlatt(ca.map(function (r) { return lrLogit(m, r.f); }), ca.map(function (r) { return r.o.y; }));
    var base = {}, W = {}, L = {};
    STRATS.forEach(function (s) {
      var a = rows.filter(function (r) { return r.s === s.id && r.t < tCal; }), w = a.filter(function (r) { return r.o.y === 1; }), l = a.filter(function (r) { return r.o.y === 0; });
      base[s.id] = a.length ? w.length / a.length : 0.3;
      /* fall back to the plan (target R / -1R) while there are few trades */
      W[s.id] = w.length >= 15 ? avg(w.map(function (r) { return r.o.R; })) : (s.tpR || 2);
      L[s.id] = l.length >= 15 ? -avg(l.map(function (r) { return r.o.R; })) : 1;
    });
    return { m: m, pl: pl, base: base, W: W, L: L, nTrain: tr.length, nCal: ca.length };
  }
  function predict(P, f) { var p = sigm(P.pl.a * lrLogit(P.m, f) + P.pl.b); return p < 0.03 ? 0.03 : p > 0.85 ? 0.85 : p; }
  /* expected net R from this strategy's real average win and loss (both already after costs) */
  function evR(P, s, p) { return p * P.W[s] - (1 - p) * P.L[s]; }
  function breakEven(P, s) { return P.L[s] / (P.W[s] + P.L[s]); }
  function explain(P, f, tf) {
    var nm = fnames(tf), a = [];
    for (var j = 0; j < NBASE; j++) { var c = P.pl.a * P.m.w[j + 1] * (f[j] - P.m.mu[j]) / P.m.sd[j]; a.push({ name: nm[j], c: c }); }
    a.sort(function (x, y) { return Math.abs(y.c) - Math.abs(x.c); }); return a.slice(0, 5);
  }

  /* ------------------------------------------------------------------ walk-forward */
  function stats(T) {
    var n = T.length, R = T.map(function (r) { return r.o.R; }), w = R.filter(function (x) { return x > 0; }), l = R.filter(function (x) { return x <= 0; });
    var gw = w.reduce(function (a, b) { return a + b; }, 0), gl = -l.reduce(function (a, b) { return a + b; }, 0), tot = gw - gl, eq = 0, pk = 0, dd = 0;
    R.forEach(function (x) { eq += x; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); });
    return { n: n, win: n ? w.length / n : 0, avgR: n ? tot / n : 0, totR: tot, pf: gl > 0 ? gw / gl : (gw > 0 ? 99 : 0), maxDD: dd, best: n ? Math.max.apply(null, R) : 0 };
  }
  function take(x, cfg) { return x.ev >= (cfg.minEV != null ? cfg.minEV : 0.1) && x.p >= (cfg.minP || 0); }
  /* Strategy gate: a strategy's picks count only while its own recent picks (last 150 on unseen data) are profitable.
     Fewer than 40 picks so far = not enough evidence = allowed. Re-opens by itself when it starts earning again. */
  var GATE = { last: 150, min: 40 };
  function gateOpen(hist) { if (!hist || hist.length < GATE.min) return true; var a = hist.slice(-GATE.last); return avg(a) > 0; }
  function walkForward(rows, cfg) {
    var folds = cfg.folds || 5, start = 0.5, N = rows.length, oos = [], fs = [], hist = {}, useGate = cfg.stratGate !== false;
    function takeG(x) { return take(x, cfg) && (!useGate || x.open); }
    if (N < 300) return { ok: false, reason: "Only " + N + " past setups. Need at least 300: add coins or switch to a shorter timeframe.", n: N };
    for (var k = 0; k < folds; k++) {
      var a = Math.floor(N * (start + (1 - start) * k / folds)), b = Math.floor(N * (start + (1 - start) * (k + 1) / folds)), tA = rows[a].t;
      var train = rows.slice(0, a).filter(function (r) { return r.o.xt <= tA; }), test = rows.slice(a, b);
      if (train.length < 200 || !test.length) continue;
      var P = fitPipeline(train, cfg);
      test.forEach(function (r) { var p = predict(P, r.f); oos.push({ r: r, p: p, base: P.base[r.s], ev: evR(P, r.s, p), fold: k, open: gateOpen(hist[r.s]) }); });
      var tk = oos.filter(function (x) { return x.fold === k && takeG(x); }).map(function (x) { return x.r; });
      oos.forEach(function (x) { if (x.fold === k && take(x, cfg)) (hist[x.r.s] = hist[x.r.s] || []).push(x.r.o.R); }); /* gate only learns from finished periods */
      fs.push({ k: k, from: test[0].t, to: test[test.length - 1].t, n: test.length, taken: stats(tk), all: stats(test) });
    }
    var bs = 0, bb = 0; oos.forEach(function (x) { bs += (x.p - x.r.o.y) * (x.p - x.r.o.y); bb += (x.base - x.r.o.y) * (x.base - x.r.o.y); });
    var skill = oos.length && bb ? 1 - bs / bb : 0, bins = [];
    [[0, .2], [.2, .3], [.3, .4], [.4, .5], [.5, .6], [.6, 1.01]].forEach(function (g) {
      var a = oos.filter(function (x) { return x.p >= g[0] && x.p < g[1]; }); if (a.length) bins.push({ lo: g[0], hi: Math.min(1, g[1]), n: a.length, pred: avg(a.map(function (x) { return x.p; })), real: avg(a.map(function (x) { return x.r.o.y; })) });
    });
    var taken = oos.filter(takeG), sT = stats(taken.map(function (x) { return x.r; })), sA = stats(oos.map(function (x) { return x.r; }));
    var posFolds = fs.filter(function (f) { return f.taken.n >= 5 && f.taken.avgR > 0; }).length, usedFolds = fs.filter(function (f) { return f.taken.n >= 5; }).length;
    var byS = STRATS.map(function (s) { var a = oos.filter(function (x) { return x.r.s === s.id; }), h = hist[s.id] || []; return { s: s, all: stats(a.map(function (x) { return x.r; })), picks: stats(a.filter(function (x) { return take(x, cfg); }).map(function (x) { return x.r; })), taken: stats(a.filter(takeG).map(function (x) { return x.r; })), recent: h.length ? avg(h.slice(-GATE.last)) : null, nPicks: h.length, open: gateOpen(h) }; });
    var gate = {}; byS.forEach(function (b) { gate[b.s.id] = !useGate || b.open; });
    var checks = [
      { ok: sT.n >= 30, txt: "At least 30 out-of-sample trades taken (" + sT.n + ")" },
      { ok: sT.avgR > 0.05, txt: "Average result after costs above +0.05R (" + sT.avgR.toFixed(2) + "R)" },
      { ok: sT.pf > 1.15, txt: "Profit factor above 1.15 (" + sT.pf.toFixed(2) + ")" },
      { ok: usedFolds >= 3 && posFolds / usedFolds >= 0.6, txt: "Profitable in at least 3 test periods and 60% of them (" + posFolds + " of " + usedFolds + ")" },
      { ok: skill > 0, txt: "Predicts better than each strategy's plain win rate (skill " + (skill * 100).toFixed(1) + "%)" }
    ];
    return { ok: checks.every(function (c) { return c.ok; }), checks: checks, skill: skill, bins: bins, taken: sT, all: sA, folds: fs, byS: byS, gate: gate, oos: oos, n: N };
  }

  /* ------------------------------------------------------------------ live */
  function liveSetups(C, B, cfg, look) {
    REG.on = cfg.regime !== false;
    var S = C.S, out = [], bm = B ? alignBtc(S, B) : null, costPct = 2 * cfg.fee + cfg.slip, last = S.n - 1, lim = cfg.entryMode === "limit"; look = look || 2;
    for (var i = Math.max(WARM, last - look + 1); i <= last; i++) {
      setupsAt(S, i, cfg.strats).forEach(function (u) {
        var kb = knobs({ tune: cfg.tune }, u.s), st = STRATS[SID[u.s]], sA = u.stopA * kb.stopK, dist = sA * S.atr[i], now = S.c[last], entry, est = false;
        if (i + 1 <= last) { var fl = fillAt(S, i, u.d, cfg.entryMode); if (fl.missed) return; entry = fl.e; } /* the fill already happened: use it */
        else { entry = S.c[i]; est = !lim; } /* not yet: limit price = this close; market fills at the next open (estimated) */
        var tR0 = u.tpR || st.tpR, tR = tR0 ? Math.max(0.5, tR0 * kb.tpK * u.stopA / sA) : null, sl = entry - u.d * dist, tp = tR ? entry + u.d * tR * dist : null, costR = costPct / 100 * entry / dist, hold = Math.max(2, Math.round(holdOf(S, u.s) * kb.holdK));
        var t1R = u.tp1R && tR ? Math.min(tR, Math.max(0.25, u.tp1R * kb.tpK * u.stopA / sA)) : null, tp1 = t1R ? entry + u.d * t1R * dist : null;
        if (i + 1 <= last && walkExit(S, i + 1, u.d, entry, sl, tp, hold, st.exit, tp1)) return; /* already exited */
        if (Math.abs(now - entry) > 0.35 * S.atr[last]) return;
        if (costR > (cfg.maxCostR || 0.25)) return; /* same minimum stop distance as the backtest */
        var f = features(S, i, u.d, u.s, sA, costR, B, bm, confAt(S, i, u.d, u.s, cfg.strats, null)); if (!f) return;
        var tps = st.exit === "prime" ? PR.tpA.map(function (a) { return entry + u.d * a * dist / PR.stopA; }) : null;
        var trail = tp == null && !tps ? (u.d > 0 ? Math.max(sl, S.lo10[last] || sl) : Math.min(sl, S.hi10[last] || sl)) : null;
        out.push({ sym: C.sym, s: u.s, d: u.d, i: i, t: S.t[i] + S.ms, entry: entry, sl: sl, tp: tp, trail: trail, tps: tps, kind: st.exit || (tp == null ? "trail" : "fixed"), mode: lim ? "limit" : "market", estimated: est, dist: dist, costR: costR, tpR: tR, tp1: tp1, tp1R: t1R, hold: hold, f: f, price: now, age: last - i });
      });
    }
    return out;
  }
  /* Apply the fill contract to a recorded call once its entry bar exists: market = that bar's open, limit = filled only if
     that bar traded back to the limit price. Stop and target keep their distance from the real entry. fixedEntry = real fill. */
  function anchor(sig, S) {
    var from = -1; for (var i = 0; i < S.n; i++) if (S.t[i] >= sig.t) { from = i; break; } if (from < 0) return null;
    if (S.t[from] !== sig.t && !sig.fixedEntry) return null; /* entry bar missing from the data */
    var d = sig.d, e;
    if (sig.fixedEntry) e = sig.entry;
    else if (sig.mode === "limit") { var px = sig.limit != null ? sig.limit : sig.entry; if (!(d > 0 ? S.l[from] <= px : S.h[from] >= px)) return { missed: true, from: from }; e = d > 0 ? Math.min(px, S.o[from]) : Math.max(px, S.o[from]); }
    else e = S.o[from];
    var dist = sig.dist, shift = e - sig.entry, sl = sig.fixedEntry ? sig.sl : e - d * dist;
    var tp = sig.tp == null ? null : sig.fixedEntry ? sig.tp : sig.tpR ? e + d * sig.tpR * dist : sig.tp + shift;
    var tp1 = sig.tp1 == null ? null : sig.fixedEntry ? sig.tp1 : sig.tp1R ? e + d * sig.tp1R * dist : sig.tp1 + shift;
    return { e: e, sl: sl, tp: tp, tp1: tp1, from: from };
  }
  /* settle a recorded call with the backtest's rules; R is net of fees, slippage and funding */
  function settle(sig, S) {
    var a = anchor(sig, S); if (!a) return null;
    if (a.missed) return { missed: true, why: "MISSED", exit: null, xt: S.t[a.from] + S.ms, R: 0, entry: null };
    var kind = sig.s && STRATS[SID[sig.s]] ? STRATS[SID[sig.s]].exit : null;
    var x = walkExit(S, a.from, sig.d, a.e, a.sl, a.tp, sig.hold, kind, a.tp1); if (!x) return null;
    var carry = carryWindow(S, sig.d, a.e, sig.dist, S.t[a.from], S.t[x.j] + S.ms, remFromParts(S, x.parts));
    return { why: x.why, exit: x.ex, xt: S.t[x.j] + S.ms, entry: a.e, sl: a.sl, tp: a.tp, tp1: a.tp1, parts: x.parts || null, carryR: carry, R: sig.d * (x.ex - a.e) / sig.dist - (sig.costR || 0) - carry };
  }

  /* ---- Lab: entry/exit variants, each tested walk-forward on unseen data, compared per strategy with the current setting.
     A variant is RECOMMENDED for a strategy only if: both have >= 50 picks, it beats the current setting by >= 0.05R per
     pick, it is itself profitable (> +0.05R per pick), and it is better in at least 4 of 5 test periods. Entry variants need limit orders, so they are reported only. */
  var LAB = [
    { id: "base", name: "Current setting", v: {} },
    { id: "stop-", name: "Stop 25% tighter", v: { stopK: 0.75 } },
    { id: "stop+", name: "Stop 25% wider", v: { stopK: 1.25 } },
    { id: "tp+", name: "Target 50% further", v: { tpK: 1.5 } },
    { id: "tp-", name: "Target 25% closer", v: { tpK: 0.75 } },
    { id: "hold-", name: "Half the holding time", v: { holdK: 0.5 } },
    { id: "hold+", name: "Double the holding time", v: { holdK: 2 } },
    { id: "lim", name: "Limit entry at signal close", v: { entryMode: "limit" }, entry: true },
    { id: "pull", name: "Pullback entry (0.25 ATR better, 2 candles)", v: { entryMode: "pull" }, entry: true },
    { id: "orig", name: "Back to the original settings", v: { stopK: 1, tpK: 1, holdK: 1 } } /* undoes an adopted tweak that stopped working */
  ];
  function labStats(wf, cfg) {
    var out = {};
    STRATS.forEach(function (s) { out[s.id] = { n: 0, sum: 0, folds: {} }; });
    wf.oos.forEach(function (x) { if (!take(x, cfg)) return; var o = out[x.r.s], f = o.folds[x.fold] = o.folds[x.fold] || { n: 0, sum: 0 }; o.n++; o.sum += x.r.o.R; f.n++; f.sum += x.r.o.R; });
    for (var k in out) out[k].avg = out[k].n ? out[k].sum / out[k].n : null;
    return out;
  }
  function lab(coins, B, cfg, only) {
    var res = [], base = null;
    LAB.filter(function (L) { return !only || only.indexOf(L.id) >= 0 || L.id === "base"; }).forEach(function (L) {
      var c = Object.assign({}, cfg, { var: L.v }), rows = buildRows(coins, B, c), wf = walkForward(rows, c);
      if (wf.reason) return;
      var st = labStats(wf, c), r = { id: L.id, name: L.name, entry: !!L.entry, v: L.v, ok: wf.ok, takenAvg: wf.taken.avgR, takenN: wf.taken.n, byS: st };
      if (L.id === "base") base = r; res.push(r);
    });
    var rec = [];
    if (base) res.forEach(function (r) {
      if (r === base) return;
      STRATS.forEach(function (s) {
        var a = base.byS[s.id], b = r.byS[s.id]; if (a.n < 50 || b.n < 50) return;
        var diff = b.avg - a.avg, better = 0, used = 0;
        Object.keys(b.folds).forEach(function (f) { var fa = a.folds[f], fb = b.folds[f]; if (!fa || fa.n < 5 || fb.n < 5) return; used++; if (fb.sum / fb.n > fa.sum / fa.n) better++; });
        r.byS[s.id].diff = diff; r.byS[s.id].better = better; r.byS[s.id].used = used;
        if (diff >= 0.05 && b.avg > 0.05 && used >= 4 && better >= 4) rec.push({ s: s.id, variant: r.id, name: r.name, entry: r.entry, v: r.v, diff: diff, better: better, used: used, base: a.avg, now: b.avg, n: b.n });
      });
    });
    rec.sort(function (x, y) { return y.diff - x.diff; });
    return { variants: res, rec: rec };
  }
  /* For live management of a Prime trade: how much should still be held right now, and which TPs have been hit. */
  function primeNow(sig, S) {
    var a = anchor(sig, S); if (!a || a.missed) return { rem: a && a.missed ? 0 : 1, tps: 0, ex: null, parts: [], missed: !!(a && a.missed) };
    return primeExit(S, a.from, sig.d, a.e, a.sl, sig.hold, S.n - 1);
  }
  /* Same for any strategy with partial exits (Prime Swing, POC pullback). */
  function partsNow(sig, S) {
    var kind = sig.s && STRATS[SID[sig.s]] ? STRATS[SID[sig.s]].exit : "prime";
    if (kind !== "half") return primeNow(sig, S);
    var a = anchor(sig, S); if (!a || a.missed) return { rem: a && a.missed ? 0 : 1, tps: 0, ex: null, parts: [], missed: !!(a && a.missed) };
    return halfExit(S, a.from, sig.d, a.e, a.sl, a.tp1, a.tp, sig.hold, S.n - 1);
  }
  var CE = { FIX: FIX, REG: REG, PAIRS: PAIRS, crossPrep: crossPrep, regOk: regOk, adx: adx, LPV: LPV, POC: POC, pocProfile: pocProfile, pocLevels: pocLevels, halfExit: halfExit, partsNow: partsNow, SMC: SMC, lab: lab, LAB: LAB, knobs: knobs, confAt: confAt, H: H, PR: PR, VP: VP, CARRY: CARRY, carryWindow: carryWindow, fillAt: fillAt, anchor: anchor, profileOf: profileOf, GATE: GATE, primeNow: primeNow, TF: TF, ema: ema, rsi: rsi, atr: atr, cols: cols, resample: resample, prepare: prepare, alignBtc: alignBtc, STRATS: STRATS, SID: SID, setupsAt: setupsAt,
    simulate: simulate, features: features, fnames: fnames, NBASE: NBASE, buildRows: buildRows, fitLR: fitLR, fitPlatt: fitPlatt, fitPipeline: fitPipeline, predict: predict,
    evR: evR, breakEven: breakEven, explain: explain, stats: stats, walkForward: walkForward, take: take, liveSetups: liveSetups, settle: settle, WARM: WARM };
  if (typeof module !== "undefined" && module.exports) module.exports = CE; else root.CE = CE;
})(typeof window !== "undefined" ? window : globalThis);
