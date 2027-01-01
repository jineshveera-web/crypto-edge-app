/* Crypto Edge - data loading, scanning, UI. Needs core.js (window.CE). */
(function () {
  "use strict";
  var CE = window.CE, H = CE.H, D = 24 * H;
  var $ = function (id) { return document.getElementById(id); };
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function ld(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function sv(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }

  /* ------------------------------------------------------------ settings */
  var DEF = { tf: "4h", risk: 500, fx: 88, maker: 0.02, taker: 0.05, gst: true, entry: "market", slip: 0.05, coins: 25, minEV: 0.1, minP: 0, lev: 5, shorts: true, regime: true, autoTrack: true,
    strats: { pull: true, brk: true, trend: true, ret: true, rsi: true, tpb: true } };
  var cfg = Object.assign({}, DEF, ld("ce_cfg", {})); cfg.strats = Object.assign({}, DEF.strats, cfg.strats || {}); if (!CE.TF[cfg.tf]) cfg.tf = "4h";
  function TFC() { return CE.TF[cfg.tf]; }
  function holdTxt(b) { var h = b * TFC().ms / H; return h < 48 ? h + " h" : Math.round(h / 24) + " days"; }
  function saveCfg() { sv("ce_cfg", cfg); }
  /* CoinDCX USDT-M futures: entry is maker (limit) or taker (market); exits are stop / market orders, so taker. 18% GST on fees. */
  function feeRT() { return ((cfg.entry === "limit" ? +cfg.maker : +cfg.taker) + +cfg.taker) * (cfg.gst ? 1.18 : 1); }
  function costPct() { return feeRT() + +cfg.slip; }
  function eng() { return { fee: feeRT() / 2, slip: +cfg.slip, minEV: +cfg.minEV, minP: +cfg.minP / 100, lambda: 8, folds: 5, strats: cfg.strats, regime: cfg.regime !== false, entryMode: cfg.entry === "limit" ? "limit" : "market" }; }

  /* ------------------------------------------------------------ tiny IndexedDB cache (falls back to memory) */
  var MEM = {}, dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise(function (res) { try { var r = indexedDB.open("crypto-edge", 1); r.onupgradeneeded = function () { r.result.createObjectStore("kv"); }; r.onsuccess = function () { res(r.result); }; r.onerror = function () { res(null); }; } catch (e) { res(null); } });
    return dbp;
  }
  function idbGet(k) { return db().then(function (d) { if (!d) return MEM[k]; return new Promise(function (res) { try { var q = d.transaction("kv").objectStore("kv").get(k); q.onsuccess = function () { res(q.result); }; q.onerror = function () { res(MEM[k]); }; } catch (e) { res(MEM[k]); } }); }); }
  function idbSet(k, v) { MEM[k] = v; return db().then(function (d) { if (!d) return; return new Promise(function (res) { try { var t = d.transaction("kv", "readwrite"); t.objectStore("kv").put(v, k); t.oncomplete = res; t.onerror = res; } catch (e) { res(); } }); }); }
  function idbClear() { MEM = {}; return db().then(function (d) { if (!d) return; return new Promise(function (res) { var t = d.transaction("kv", "readwrite"); t.objectStore("kv").clear(); t.oncomplete = res; t.onerror = res; }); }); }

  /* ------------------------------------------------------------ market data */
  function getJ(url) {
    var ctl = new AbortController(), to = setTimeout(function () { ctl.abort(); }, 15000);
    return fetch(url, { signal: ctl.signal }).then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); }).finally(function () { clearTimeout(to); });
  }
  var SKIP = {}; ("USDC USDE FDUSD DAI TUSD USD1 PYUSD BUSD USDP EUR XAUT PAXG SNDK SOXL SOXS SKHYNIX TSLA NVDA AAPL AMZN GOOGL GOOG MSFT META NFLX AMD INTC MU COIN HOOD MSTR CRCL PLTR SPY QQQ TQQQ SQQQ ORCL AVGO TSM BABA UBER DIS NKE BA JPM V MA WMT KO PEP ADBE CRM PYPL SHOP SQ").split(" ").forEach(function (x) { SKIP[x] = 1; });
  function okSym(s) { if (!/USDT$/.test(s) || /[-_]/.test(s)) return false; var b = s.replace(/USDT$/, "").replace(/^1000+/, ""); return !SKIP[b]; }
  var SOURCES = [
    { id: "bybit", name: "Bybit USDT perpetuals", hosts: ["https://api.bybit.com", "https://api.bytick.com"], h: 0,
      get: function (p) { var me = this; return getJ(me.hosts[me.h] + p).catch(function (e) { me.h = 1 - me.h; return getJ(me.hosts[me.h] + p); }).then(function (j) { if (j.retCode !== 0) throw new Error(j.retMsg || "Bybit error"); return j.result; }); },
      tickers: function () { return this.get("/v5/market/tickers?category=linear").then(function (r) { return r.list.filter(function (t) { return okSym(t.symbol); }).map(function (t) { return { sym: t.symbol, turn: +t.turnover24h, px: +t.lastPrice }; }); }); },
      page: function (sym, start, T) { return this.get("/v5/market/kline?category=linear&symbol=" + sym + "&interval=" + { "1h": "60", "4h": "240", "1d": "D" }[T.id] + "&start=" + start + "&end=" + (start + 999 * T.ms) + "&limit=1000").then(function (r) { return r.list.map(function (x) { return { t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[6] }; }).reverse(); }); },
      /* funding settlements and open interest: newest first, 200 per page, paged backwards by endTime */
      fundPage: function (sym, end) { return this.get("/v5/market/funding/history?category=linear&symbol=" + sym + "&endTime=" + end + "&limit=200").then(function (r) { return r.list.map(function (x) { return { t: +x.fundingRateTimestamp, v: +x.fundingRate }; }).reverse(); }); },
      oiPage: function (sym, end, T) { return this.get("/v5/market/open-interest?category=linear&symbol=" + sym + "&intervalTime=" + T.id + "&endTime=" + end + "&limit=200").then(function (r) { return r.list.map(function (x) { return { t: +x.timestamp, v: +x.openInterest }; }).reverse(); }); } },
    { id: "binance", name: "Binance spot", host: "https://data-api.binance.vision",
      tickers: function () { return getJ(this.host + "/api/v3/ticker/24hr?type=MINI").then(function (l) { return l.filter(function (t) { return okSym(t.symbol); }).map(function (t) { return { sym: t.symbol, turn: +t.quoteVolume, px: +t.lastPrice }; }); }); },
      page: function (sym, start, T) { return getJ(this.host + "/api/v3/klines?symbol=" + sym + "&interval=" + T.id + "&startTime=" + start + "&limit=1000").then(function (l) { return l.map(function (x) { return { t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[7] }; }); }); } }
  ];
  var SRC = null;
  function pickSource() {
    var pref = ld("ce_src", "bybit"), order = SOURCES.slice().sort(function (a, b) { return (b.id === pref) - (a.id === pref); }), errs = [];
    function next(k) {
      if (k >= order.length) return Promise.reject(new Error("No market data source reachable (" + errs.join("; ") + "). Try mobile data instead of Wi-Fi, or another network."));
      var s = order[k]; return s.tickers().then(function (t) { if (t.length < 5) throw new Error("empty list"); SRC = s; sv("ce_src", s.id); return t; }).catch(function (e) { errs.push(s.name + ": " + e.message); return next(k + 1); });
    }
    return next(0);
  }
  /* Load closed candles of the chosen timeframe, using the cache and fetching only what is new. */
  function loadSym(sym, Tx) {
    var T = Tx || TFC(), ms = T.ms, key = SRC.id + ":" + T.id + ":" + sym, now = Date.now(), from0 = Math.floor((now - T.days * D) / ms) * ms;
    return idbGet(key).then(function (c) {
      var bars = c && c.length ? c.filter(function (b) { return b.t >= from0; }) : [], start = bars.length && bars[0].t <= from0 + 2 * ms ? bars[bars.length - 1].t + ms : from0;
      if (start < from0 + 2 * ms) bars = [];
      var pages = 0;
      function more(s) {
        if (s + ms > now || pages > 12) return Promise.resolve();
        pages++;
        return SRC.page(sym, s, T).then(function (p) {
          p = p.filter(function (b) { return b.t >= s; }); if (!p.length) return;
          bars = bars.concat(p); if (p.length >= 990) return more(p[p.length - 1].t + ms);
        });
      }
      return more(start).then(function () {
        var seen = {}, out = [];
        bars.forEach(function (b) { if (!seen[b.t] && b.t + ms <= now && b.h > 0) { seen[b.t] = 1; out.push(b); } });
        out.sort(function (a, b) { return a.t - b.t; });
        idbSet(key, out); return out;
      });
    });
  }
  /* Backward pager for funding / open interest with cache: fetches only records newer than what is stored. */
  function loadBack(key, from, pageFn) {
    return idbGet(key).then(function (c) {
      var have = c && c.length && c[0].t <= from + 3 * D ? c : [], stop = have.length ? have[have.length - 1].t : from - 1, acc = [], pages = 0;
      function more(end) {
        if (pages++ > 30) return Promise.resolve();
        return pageFn(end).then(function (p) {
          acc = p.filter(function (x) { return x.t > stop; }).concat(acc);
          if (p.length >= 190 && p[0].t > stop) return more(p[0].t - 1);
        });
      }
      return more(Date.now()).then(function () {
        var all = have.concat(acc).filter(function (x) { return x.t >= from - 3 * D && x.v === x.v; }), seen = {}, out = [];
        all.forEach(function (x) { if (!seen[x.t]) { seen[x.t] = 1; out.push(x); } }); out.sort(function (a, b) { return a.t - b.t; });
        idbSet(key, out); return out;
      });
    }).catch(function () { return []; });
  }
  function loadExt(sym) {
    if (!SRC.fundPage) return Promise.resolve({});
    var T = TFC(), from = Date.now() - T.days * D;
    return loadBack("f:" + sym, from, function (e) { return SRC.fundPage(sym, e); }).then(function (f) {
      return loadBack("oi:" + T.id + ":" + sym, from, function (e) { return SRC.oiPage(sym, e, T); }).then(function (o) { return { fund: f, oi: o }; });
    });
  }
  function pool(items, n, fn) { var i = 0; function run() { if (i >= items.length) return Promise.resolve(); var x = items[i++]; return fn(x).catch(function () {}).then(run); } var w = []; for (var k = 0; k < n; k++) w.push(run()); return Promise.all(w); }
  function pause() { return new Promise(function (r) { setTimeout(r, 0); }); }

  /* ------------------------------------------------------------ state + scan */
  var ST = { coins: [], B: null, rows: null, wf: null, P: null, live: [], at: 0, busy: false, err: "" };
  var TRACK = ld("ce_track", []);
  function prog(txt, frac) { $("stat").textContent = txt; $("bar").style.display = frac == null ? "none" : "block"; if (frac != null) $("barb").style.width = Math.round(frac * 100) + "%"; }

  function scan() {
    if (ST.busy) return; ST.busy = true; ST.err = ""; $("go").disabled = true; prog("Finding the most traded coins…", 0.02);
    return pickSource().then(function (tk) {
      tk.sort(function (a, b) { return b.turn - a.turn; });
      /* fixed watch list: picked once by 24h volume, kept until you re-pick, so the model keeps learning the same coins */
      if (!cfg.pinned || !cfg.pinned.length || cfg.repick) { cfg.pinned = tk.slice(0, cfg.coins).map(function (t) { return t.sym; }); cfg.pinnedAt = Date.now(); cfg.repick = false; saveCfg(); }
      var live = {}; tk.forEach(function (t) { live[t.sym] = 1; });
      var syms = cfg.pinned.filter(function (s) { return live[s]; }); ST.delisted = cfg.pinned.filter(function (s) { return !live[s]; });
      if (syms.indexOf("BTCUSDT") < 0) syms.unshift("BTCUSDT");
      var data = {}, done = 0;
      var T = TFC(), ext = {};
      return pool(syms, 4, function (s) { return loadSym(s).then(function (b) { if (b.length > 320) data[s] = b; return b.length > 320 ? loadExt(s) : {}; }).then(function (x) { ext[s] = x; prog("Loading " + T.id + " candles, funding and open interest " + (++done) + "/" + syms.length + " (" + SRC.name + ")", 0.05 + 0.6 * done / syms.length); }); })
        .then(function () {
          if (!data.BTCUSDT) throw new Error("Could not load BTC history, which every coin is compared against.");
          var list = syms.filter(function (s) { return data[s]; }), coins = [], k = 0;
          function prepNext() {
            if (k >= list.length) return Promise.resolve();
            var s = list[k++]; coins.push({ sym: s, S: CE.prepare(data[s], T.id, ext[s]) }); prog("Calculating indicators " + k + "/" + list.length, 0.65 + 0.15 * k / list.length);
            return pause().then(prepNext);
          }
          return prepNext().then(function () { ST.coins = coins; ST.B = coins.filter(function (c) { return c.sym === "BTCUSDT"; })[0].S; });
        });
    }).then(function () { prog("Training and testing the model…", 0.85); return pause(); }).then(recompute)
      .catch(function (e) { ST.err = e.message; prog("Scan failed: " + e.message); })
      .finally(function () { ST.busy = false; $("go").disabled = false; render(); schedule(); });
  }
  /* Everything after the download: rebuild setups, walk-forward test, final model, live signals. Runs again when settings change. */
  function recompute() {
    if (!ST.coins.length) return;
    var E = eng(), coins = ST.coins;
    ST.rows = CE.buildRows(coins, ST.B, E);
    if (!cfg.shorts) ST.rows = ST.rows.filter(function (r) { return r.d > 0; });
    ST.wf = CE.walkForward(ST.rows, E);
    ST.P = ST.rows.length >= 300 ? CE.fitPipeline(ST.rows, E) : null;
    var live = [];
    coins.forEach(function (C) { CE.liveSetups(C, ST.B, E, 2).forEach(function (x) { if (!cfg.shorts && x.d < 0) return; live.push(x); }); });
    live.forEach(function (x) {
      x.p = ST.P ? CE.predict(ST.P, x.f) : null; x.ev = x.p == null ? null : CE.evR(ST.P, x.s, x.p);
      x.gated = !!(ST.wf && ST.wf.gate && ST.wf.gate[x.s] === false);
      x.take = !!(ST.wf && ST.wf.ok && x.p != null && !x.gated && CE.take({ p: x.p, ev: x.ev }, E));
      x.why = ST.P ? CE.explain(ST.P, x.f, cfg.tf) : []; x.be = ST.P ? CE.breakEven(ST.P, x.s) : null; x.W = ST.P ? ST.P.W[x.s] : null;
    });
    live.sort(function (a, b) { return (b.ev || -9) - (a.ev || -9); });
    ST.live = live; ST.at = Date.now();
    settleAll(); autoTrack(); logLearn(); prog(statusLine(), null);
    sv("ce_last", { at: ST.at, src: SRC && SRC.name, n: coins.length, tf: cfg.tf });
  }
  function statusLine() {
    if (!ST.wf) return "Not scanned yet.";
    var t = new Date(ST.at), last = ST.B ? new Date(ST.B.t[ST.B.n - 1] + ST.B.ms) : null;
    return TFC().id + " candles · scanned " + t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + " · " + ST.coins.length + " coins · " + (ST.rows ? ST.rows.length.toLocaleString() : 0) + " past setups · last candle closed " + (last ? last.toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "?");
  }

  /* ------------------------------------------------------------ paper tracking */
  function sigId(x) { return x.sym + "|" + x.s + "|" + x.d + "|" + x.t; }
  function track(x, how) {
    var id = sigId(x); if (TRACK.some(function (t) { return t.id === id; })) return false;
    TRACK.unshift({ id: id, sym: x.sym, s: x.s, d: x.d, t: x.t, entry: x.entry, sl: x.sl, tp: x.tp, tp1: x.tp1, tp1R: x.tp1R, dist: x.dist, hold: x.hold, tpR: x.tpR, tf: cfg.tf, mode: x.mode || "market", limit: x.mode === "limit" ? x.entry : null, costR: x.costR, p: x.p, ev: x.ev, take: x.take, edge: !!(ST.wf && ST.wf.ok), how: how, at: Date.now(), res: null });
    if (TRACK.length > 2000) TRACK.length = 2000; sv("ce_track", TRACK); return true;
  }
  /* Settle recorded calls with the backtest's contract: entry re-anchored to the real fill (next open, or limit filled/missed),
     R net of fees, slippage and funding, Prime partial exits kept. Calls from another timeframe are settled on that timeframe's candles. */
  function applySettle(t, S) {
    if (!t.mode) t.mode = "market";
    var r = CE.settle(t, S);
    if (r) {
      if (r.missed) { t.res = { why: "MISSED", R: 0, missed: true, xt: r.xt }; return; }
      t.entry = r.entry; t.sl = r.sl; t.tp = r.tp; if (r.tp1 != null) t.tp1 = r.tp1; t.anchored = true;
      t.res = { why: r.why, exit: r.exit, xt: r.xt, R: r.R, carryR: r.carryR, parts: r.parts ? r.parts.map(function (q) { return { why: q.why, fr: q.fr, px: q.px, t: q.t }; }) : null };
      return;
    }
    if (!t.anchored) { var a = CE.anchor(t, S); if (a && !a.missed) { t.entry = a.e; t.sl = a.sl; t.tp = a.tp; if (a.tp1 != null) t.tp1 = a.tp1; t.anchored = true; } }
  }
  function settleAll() {
    var by = {}; ST.coins.forEach(function (c) { by[c.sym] = c.S; });
    TRACK.forEach(function (t) { if (t.res || (t.tf || "1h") !== cfg.tf) return; if (by[t.sym]) applySettle(t, by[t.sym]); else t.waiting = "coin no longer in the watch list"; });
    sv("ce_track", TRACK);
    settleOtherTf();
  }
  var otherBusy = false;
  function settleOtherTf() {
    var todo = {}; TRACK.forEach(function (t) { var tf = t.tf || "1h"; if (!t.res && tf !== cfg.tf && CE.TF[tf]) { var k = tf + "|" + t.sym; (todo[k] = todo[k] || []).push(t); } });
    var keys = Object.keys(todo); if (!keys.length || otherBusy || !SRC) return; otherBusy = true;
    pool(keys, 2, function (k) {
      var tf = k.split("|")[0], sym = k.split("|")[1];
      return loadSym(sym, CE.TF[tf]).then(function (bars) { if (bars.length < 30) throw new Error("no candles"); var S = CE.prepare(bars, tf); todo[k].forEach(function (t) { t.waiting = null; applySettle(t, S); }); })
        .catch(function () { todo[k].forEach(function (t) { t.waiting = "could not load " + tf + " candles yet"; }); });
    }).then(function () { otherBusy = false; sv("ce_track", TRACK); if (VIEW === "track" || VIEW === "strat") render(); });
  }
  function autoTrack() {
    var fresh = [];
    /* every live call is recorded (not only TAKE), so each strategy builds its own live record */
    ST.live.forEach(function (x) { if ((cfg.autoTrack || x.take) && track(x, "auto") && x.take) fresh.push(x); });
    if (fresh.length) notify(fresh);
  }
  /* ------------------------------------------------------------ learning log: one snapshot per scan */
  var LEARN = ld("ce_learn", []);
  function hitOf(t) { return t.tp != null ? /^TP/.test(t.res.why) : t.res.R > 0; }
  function liveAcc(list) {
    var a = list.filter(function (t) { return t.res && !t.res.missed && t.p != null; }), n = a.length; if (!n) return { n: 0 };
    var hits = 0, pr = 0, br = 0, R = 0; a.forEach(function (t) { var h = hitOf(t) ? 1 : 0; hits += h; pr += t.p; br += (t.p - h) * (t.p - h); R += t.res.R; });
    return { n: n, hit: hits / n, pred: pr / n, brier: br / n, R: R };
  }
  function logLearn() {
    var w = ST.wf; if (!w || w.reason) return;
    var cal = 0, cn = 0; w.bins.forEach(function (b) { cal += Math.abs(b.pred - b.real) * b.n; cn += b.n; });
    var e = { at: Date.now(), tf: cfg.tf, n: w.n, ok: w.ok, tk: +w.taken.avgR.toFixed(3), tn: w.taken.n, win: +w.taken.win.toFixed(3), sk: +w.skill.toFixed(4), cal: cn ? +(cal / cn).toFixed(4) : null, s: {}, live: liveAcc(TRACK.filter(function (t) { return (t.tf || "1h") === cfg.tf; })) };
    w.byS.forEach(function (b) { e.s[b.s.id] = [+b.picks.avgR.toFixed(3), b.picks.n, b.open ? 1 : 0, b.taken.n]; });
    var last = LEARN[LEARN.length - 1]; if (last && last.tf === e.tf && e.at - last.at < 30 * 60000) LEARN[LEARN.length - 1] = e; else LEARN.push(e);
    if (LEARN.length > 400) LEARN = LEARN.slice(-400); sv("ce_learn", LEARN);
  }
  function spark(vals, zero) {
    var v = vals.filter(function (x) { return x != null && x === x; }); if (v.length < 2) return '<p class="fine">Builds up over the next scans.</p>';
    var lo = Math.min.apply(null, v.concat(zero != null ? [zero] : [])), hi = Math.max.apply(null, v.concat(zero != null ? [zero] : [])), r = hi - lo || 1, W = 300, Hh = 40;
    var pts = v.map(function (x, i) { return (i / (v.length - 1) * W).toFixed(1) + "," + (Hh - 3 - (x - lo) / r * (Hh - 6)).toFixed(1); }).join(" ");
    var z = zero != null ? '<line x1="0" x2="' + W + '" y1="' + (Hh - 3 - (zero - lo) / r * (Hh - 6)).toFixed(1) + '" y2="' + (Hh - 3 - (zero - lo) / r * (Hh - 6)).toFixed(1) + '" stroke="currentColor" stroke-opacity=".25" stroke-dasharray="3 3"/>' : "";
    return '<svg viewBox="0 0 ' + W + " " + Hh + '" preserveAspectRatio="none" style="width:100%;height:40px;display:block;color:var(--ink)">' + z + '<polyline fill="none" stroke="var(--acc)" stroke-width="2" vector-effect="non-scaling-stroke" points="' + pts + '"/></svg>';
  }
  function notify(list) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    var body = list.map(function (x) { return (x.d > 0 ? "LONG " : "SHORT ") + base(x.sym) + " " + Math.round(x.p * 100) + "%"; }).join(", ");
    navigator.serviceWorker && navigator.serviceWorker.getRegistration().then(function (r) { if (r) r.showNotification("Crypto Edge: new TAKE signal", { body: body, icon: "icon-192.png", tag: "ce" }); else new Notification("Crypto Edge", { body: body }); }).catch(function () {});
  }
  var timer = null;
  function schedule() { clearTimeout(timer); var n = Date.now(), next = Math.ceil(n / H) * H + 75000 - n; if (next < 60000) next += H; timer = setTimeout(function () { if (document.visibilityState === "visible" || cfg.background) scan(); else schedule(); }, next); }
  /* Laptop mode: browsers slow down timers in hidden tabs, so also check every 5 minutes whether a scan is overdue. */
  setInterval(function () { if (cfg.background && !ST.busy && ST.at && Date.now() - ST.at > H + 5 * 60000) scan(); }, 5 * 60000);
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible" && ST.at && Date.now() - ST.at > H && !ST.busy) scan(); });

  /* ------------------------------------------------------------ formatting */
  function base(s) { return s.replace(/USDT$/, ""); }
  function px(p) { return p >= 1000 ? p.toFixed(1) : p >= 10 ? p.toFixed(3) : p >= 1 ? p.toFixed(4) : p.toPrecision(4); }
  function rs(v) { return (v < 0 ? "−" : "") + "₹" + Math.abs(Math.round(v)).toLocaleString("en-IN"); }
  function pc(x, d) { return (x * 100).toFixed(d || 0) + "%"; }
  /* R results with their rupee value next to them: 1R = the "Risk per trade (₹)" setting */
  function sRonly(x) { return (x >= 0 ? "+" : "−") + Math.abs(x).toFixed(2) + "R"; }
  function sRs(x) { return (x >= 0 ? "+" : "−") + "₹" + Math.round(Math.abs(x) * (cfg.risk || 500)).toLocaleString("en-IN"); }
  function sR(x) { var sg = x >= 0 ? "+" : "−"; return sg + Math.abs(x).toFixed(2) + "R | " + sg + "₹" + Math.round(Math.abs(x) * (cfg.risk || 500)).toLocaleString("en-IN"); }
  function sname(id) { return CE.STRATS[CE.SID[id]].name; }
  function ago(t) { var m = Math.round((Date.now() - t) / 60000); return m < 60 ? m + " min ago" : Math.round(m / 60) + " h ago"; }

  /* ------------------------------------------------------------ views */
  function verdictHTML() {
    var w = ST.wf; if (!w) return "";
    if (w.reason) return '<div class="verdict"><b class="big">Not enough history yet</b><p class="fine">' + esc(w.reason) + "</p></div>";
    if (w.ok) return '<div class="verdict ok"><b class="big">Edge confirmed on unseen data</b><p class="fine">Over the newest ' + w.all.n.toLocaleString() + " setups it never trained on, trades it would have taken averaged <b>" + sR(w.taken.avgR) + "</b> after costs (" + w.taken.n + " trades, profit factor " + w.taken.pf.toFixed(2) + "). Past results, not a promise.</p></div>";
    var failed = w.checks.filter(function (c) { return !c.ok; }).map(function (c) { return c.txt; });
    return '<div class="verdict"><b class="big">No proven edge right now</b><p class="fine">The model failed its test on data it never saw: ' + esc(failed.join("; ")) + ". Signals below are for paper tracking only. Don't trade them with money.</p></div>";
  }
  function sizing(x) {
    var fx = +cfg.fx, qty = cfg.risk / (x.dist * fx), notU = qty * x.entry, notR = notU * fx, fees = notR * costPct() / 100, lev = +cfg.lev, margin = notR / lev, stopPct = x.dist / x.entry * 100;
    return { qty: qty, notR: notR, fees: fees, margin: margin, lev: lev, stopPct: stopPct, liqRisk: stopPct > 60 / lev, loss: cfg.risk + fees, gain: x.tp1 != null ? cfg.risk * (0.5 * x.tp1R + 0.5 * x.tpR) - fees : x.tp != null ? cfg.risk * x.tpR - fees : (x.W || 2) * cfg.risk };
  }
  function sigCard(x) {
    var z = sizing(x), L = x.d > 0, tag = !ST.wf || !ST.wf.ok ? '<span class="tag">NO EDGE · paper only</span>' : x.take ? '<span class="tag take">TAKE</span>' : '<span class="tag">SKIP · ' + (x.gated ? "this strategy is losing lately" : x.ev < +cfg.minEV ? "expected value too low" : "confidence below your minimum") + "</span>";
    var p = x.p == null ? "–" : Math.round(x.p * 100), id = sigId(x), tracked = TRACK.some(function (t) { return t.id === id; });
    var why = x.why.map(function (w) { return "<div><span>" + esc(w.name) + '</span><span class="' + (w.c >= 0 ? "up" : "dn") + '">' + (w.c >= 0 ? "raises odds" : "lowers odds") + "</span></div>"; }).join("");
    return '<div class="card sig"><div class="top"><div><div class="sym">' + esc(base(x.sym)) + ' <span class="side ' + (L ? "L" : "S") + '">' + (L ? "LONG" : "SHORT") + "</span></div>" +
      '<p class="fine">' + esc(sname(x.s)) + " · fired " + ago(x.t) + " · now " + px(x.price) + (x.f && (x.f[30] || x.f[31]) ? " · " + (x.f[30] ? x.f[30] + " other " + (x.f[30] > 1 ? "strategies agree" : "strategy agrees") : "") + (x.f[30] && x.f[31] ? ", " : "") + (x.f[31] ? x.f[31] + " point the other way" : "") : "") + "</p>" + tag + "</div>" +
      '<div class="conf"><div class="p">' + p + "<small>%</small></div><div class=\"fine\">" + (x.tp != null && x.tp1 == null ? "chance target<br>hits before stop" : "chance it closes<br>in profit") + "</div></div></div>" +
      (x.p != null ? '<div class="meter" title="break-even ' + pc(x.be) + '"><b style="width:' + Math.min(100, x.p * 100) + '%"></b><i style="left:' + Math.min(100, x.be * 100) + '%"></i></div><p class="fine">Black tick = break-even after fees (' + pc(x.be) + "). Expected value " + '<b class="' + (x.ev >= 0 ? "up" : "dn") + '">' + sR(x.ev) + "</b> ≈ " + rs(x.ev * cfg.risk) + " per trade.</p>" : "") +
      '<div class="lv"><div><span>' + (x.mode === "limit" ? "Limit buy/sell at" : x.estimated ? "Entry ≈ next open" : "Entry (filled)") + '</span><b>' + px(x.entry) + '</b></div><div><span>Stop</span><b class="dn">' + px(x.sl) + '</b></div>' + (x.tp1 != null ? '<div><span>Half off at</span><b class="up">' + px(x.tp1) + '</b></div><div><span>Rest at</span><b class="up">' + px(x.tp) + "</b></div>" : x.tp != null ? '<div><span>Target</span><b class="up">' + px(x.tp) + "</b></div>" : x.tps ? '<div><span>First take-profit</span><b class="up">' + px(x.tps[0]) + "</b></div>" : '<div><span>Trailing exit</span><b>' + px(x.trail) + "</b></div>") + "</div>" +
      '<div class="kv"><span>Quantity</span><span>' + (z.qty >= 100 ? z.qty.toFixed(0) : z.qty.toPrecision(4)) + " " + esc(base(x.sym)) + "</span><span>Position size</span><span>" + rs(z.notR) + "</span><span>Margin at " + z.lev + "×</span><span>" + rs(z.margin) + "</span>" +
      "<span>Loss at stop (incl. fees)</span><span class=\"dn\">" + rs(-z.loss) + "</span><span>" + (x.tp1 != null ? "Profit if both targets hit (after fees)" : x.tp != null ? "Profit at target (after fees)" : "Average past win (after fees)") + "</span><span class=\"up\">" + rs(z.gain) + "</span><span>Close anyway after</span><span>" + holdTxt(x.hold) + "</span></div>" + (x.tps ? '<p class="fine">Prime Swing: take 25% of what you hold at ' + x.tps.map(px).join(", ") + ' (holding 75% → 56% → 42%), then 25% more each time RSI drops back from overbought (oversold for shorts) or price closes back inside the Bollinger band. Close the rest on the opposite signal, or if a ' + TFC().id + ' candle closes back past your entry after the third take-profit. Track it below to see the "hold %" update.</p>' : x.tp1 != null ? '<p class="fine">' + esc(sname(x.s)) + ': close half at ' + px(x.tp1) + ' (the value-area edge) and leave the stop where it is; close the rest at ' + px(x.tp) + '. Close anything left after ' + holdTxt(x.hold) + '.</p>' : x.tp == null ? '<p class="fine">No fixed target: move your stop to the trailing-exit level each ' + TFC().id + ' candle (the ' + (x.d > 0 ? "lowest low" : "highest high") + ' of the last 10 candles) and let the trend run.</p>' : "") +
      (z.liqRisk ? '<p class="fine dn">Stop is ' + z.stopPct.toFixed(1) + "% away: at " + z.lev + "× leverage liquidation could come first. Use lower leverage.</p>" : "") +
      (why ? '<details class="why"><summary>Why this score</summary>' + why + "</details>" : "") +
      '<div style="margin-top:10px"><button data-track="' + esc(id) + '"' + (tracked ? " disabled" : "") + ">" + (tracked ? "Tracking" : "Paper-track this") + "</button></div></div>";
  }
  function renderSig() {
    var v = $("v-sig");
    if (!ST.wf) { v.innerHTML = '<div class="card"><h2 style="margin-top:0">How this works</h2><p>Press <b>Scan now</b>. The app downloads about ' + TFC().days + " days of " + TFC().id + " candles, funding rates and open interest for the " + cfg.coins + " most traded coins, finds every past setup from your Scalper and Turtle strategies, and learns which ones reached target first after fees.</p><p>It then tests itself on the newest data it never saw. Only if that test passes does it mark live setups as <b>TAKE</b>, each with a calibrated confidence.</p><p class=\"fine\">First scan takes about a minute; later scans only fetch new candles.</p>" + (ST.err ? '<p class="dn">' + esc(ST.err) + "</p>" : "") + "</div>"; return; }
    var take = ST.live.filter(function (x) { return x.take; }), rest = ST.live.filter(function (x) { return !x.take; });
    v.innerHTML = verdictHTML() + (ST.err ? '<p class="dn">' + esc(ST.err) + "</p>" : "") +
      (take.length ? "<h2>Take (" + take.length + ")</h2>" + take.map(sigCard).join("") : '<div class="card"><b>No trade worth taking right now.</b><p class="fine">' + (ST.wf.ok ? "No live setup has expected value above +" + cfg.minEV + "R. That is normal: good setups come a few times a day across all coins." : "Waiting for the model to pass its test.") + " Next scan a minute after the hour.</p></div>") +
      (rest.length ? "<h2>Other live setups (" + rest.length + ")</h2>" + rest.map(sigCard).join("") : "");
  }
  function renderModel() {
    var v = $("v-model"), w = ST.wf; if (!w || w.reason) { v.innerHTML = '<div class="card"><p>' + (w ? esc(w.reason) : "Run a scan first.") + "</p></div>"; return; }
    var checks = w.checks.map(function (c) { return '<div class="ck"><b class="' + (c.ok ? "up" : "dn") + '">' + (c.ok ? "✓" : "✗") + "</b><span>" + esc(c.txt) + "</span></div>"; }).join("");
    var cal = w.bins.map(function (b) { return '<div class="r"><span>Said ' + pc(b.pred) + '</span><div class="tr"><b style="width:' + (b.real * 100).toFixed(1) + '%"></b><i style="left:' + (b.pred * 100).toFixed(1) + '%"></i></div><span class="num">' + pc(b.real) + "</span></div>"; }).join("");
    var folds = w.folds.map(function (f) { return "<tr><td>" + new Date(f.from).toLocaleDateString([], { day: "numeric", month: "short" }) + "–" + new Date(f.to).toLocaleDateString([], { day: "numeric", month: "short" }) + '</td><td class="num">' + f.taken.n + '</td><td class="num">' + pc(f.taken.win) + '</td><td class="num ' + (f.taken.avgR >= 0 ? "up" : "dn") + '">' + (f.taken.n ? sR(f.taken.avgR) : "–") + '</td><td class="num">' + sR(f.all.avgR) + "</td></tr>"; }).join("");
    var strat = w.byS.map(function (s) { return "<tr><td>" + esc(s.s.name) + '<br><span class="fine">' + esc(s.s.from) + '</span></td><td class="num">' + s.all.n + '</td><td class="num ' + (s.all.avgR >= 0 ? "up" : "dn") + '">' + sR(s.all.avgR) + '</td><td class="num">' + s.picks.n + '</td><td class="num ' + (s.picks.avgR >= 0 ? "up" : "dn") + '">' + (s.picks.n ? sR(s.picks.avgR) : "–") + '</td><td class="num">' + s.taken.n + "</td></tr>"; }).join("");
    var wts = "";
    if (ST.P) {
      var a = []; var FN = CE.fnames(cfg.tf); for (var j = 0; j < CE.NBASE; j++) a.push({ n: FN[j], w: ST.P.m.w[j + 1] * ST.P.pl.a }); a.sort(function (x, y) { return Math.abs(y.w) - Math.abs(x.w); });
      var mx = Math.abs(a[0].w) || 1;
      wts = '<div class="bars">' + a.slice(0, 8).map(function (f) { return '<div class="r" style="grid-template-columns:minmax(0,1fr) 90px"><span>' + esc(f.n) + '</span><div class="tr"><b style="width:' + (Math.abs(f.w) / mx * 100).toFixed(0) + "%;background:" + (f.w >= 0 ? "var(--up)" : "var(--dn)") + '"></b></div></div>'; }).join("") + '</div><p class="fine">Green: higher value raises the odds. Red: lowers them. Signed in the trade\'s direction, so "4h trend" means the 4h trend agrees with the trade.</p>';
    }
    v.innerHTML = verdictHTML() + '<h2>The test</h2><div class="card">' + checks + '<p class="fine">Expanding walk-forward: the model is trained only on setups that finished before each test period, then scored on that period. CoinDCX fees (' + (cfg.entry === "limit" ? "limit entry " + cfg.maker : "market entry " + cfg.taker) + "% + market exit " + cfg.taker + "%" + (cfg.gst ? " + 18% GST" : "") + " = " + feeRT().toFixed(3) + "% round trip) plus " + cfg.slip + "% slippage are subtracted from every trade.</p></div>" +
      '<h2>Taken vs every setup</h2><div class="card"><div class="kv"><span>Every setup (no filter)</span><span>' + w.all.n + " · " + pc(w.all.win) + " won · " + sR(w.all.avgR) + "</span><span>Model's picks (EV ≥ " + cfg.minEV + "R)</span><span>" + w.taken.n + " · " + pc(w.taken.win) + " won · " + sR(w.taken.avgR) + "</span><span>Profit factor (picks)</span><span>" + w.taken.pf.toFixed(2) + "</span><span>Worst drawdown (picks)</span><span>" + w.taken.maxDD.toFixed(1) + "R</span></div><p class=\"fine\">\"Won\" = closed with a profit after costs. R = what you risk per trade (₹" + cfg.risk + " now).</p></div>" +
      '<h2>Is the confidence honest?</h2><div class="card bars">' + cal + '<p class="fine">Orange bar = how often the target was really hit; black tick = what the model said. Close together means the % can be trusted. Out-of-sample only.</p></div>' +
      '<h2>Each test period</h2><div class="card scroll"><table><tr><th>Period</th><th>Picks</th><th>Won</th><th>Avg</th><th>All setups</th></tr>' + folds + "</table></div>" +
      '<h2>By strategy (unseen data)</h2><div class="card scroll"><table><tr><th>Strategy</th><th>All</th><th>Avg</th><th>Picks</th><th>Avg</th><th>Taken</th></tr>' + strat + "</table></div>" +
      '<h2>How trades are filled and charged</h2><div class="card"><p class="fine">' + (cfg.entry === "limit" ? "Limit entry at the signal candle's close, filled only if the next candle trades back to it (" + (ST.rows && (ST.rows.missed + ST.rows.filled) ? ST.rows.missed + " of " + (ST.rows.missed + ST.rows.filled) + " past orders not filled" : "no history yet") + ")." : "Market entry at the open of the candle after the signal (the signal is only confirmed when its candle closes).") + " Funding is charged on every trade for each settlement while it is held" + (ST.rows ? " (average " + sR(-ST.rows.carry) + " per trade" + ")" : "") + ", using Bybit's funding history; where that is missing, 0.01% per 8 hours is charged to either side. Prime Swing pays funding only on the part still held, and every partial exit is recorded.</p></div>" +
      learnHTML() +
      "<h2>What the model looks at</h2><div class=\"card\">" + wts + "</div>" +
      '<p class="fine">Data: ' + esc(SRC ? SRC.name : "") + ", " + ST.coins.length + " coins, " + TFC().days + " days of " + TFC().id + " candles; funding and open interest for " + ST.coins.filter(function (c) { return c.S.hasExt; }).length + " of them. Model: regularised logistic regression with Platt calibration, retrained every scan.</p>";
  }
  function learnHTML() {
    var L = LEARN.filter(function (e) { return e.tf === cfg.tf; }), la = liveAcc(TRACK.filter(function (t) { return (t.tf || "1h") === cfg.tf; })), f = L[0], l = L[L.length - 1];
    return "<h2>Is it learning?</h2><div class=\"card\"><p class=\"fine\">Every scan retrains on all history including the newest finished calls, re-tests on unseen data, and updates the strategy switches. " + L.length + " scans logged" + (f ? " since " + new Date(f.at).toLocaleDateString([], { day: "numeric", month: "short" }) : "") + ".</p>" +
      '<p class="fine" style="margin-top:8px">Model\'s picks: average result on unseen data</p>' + spark(L.map(function (e) { return e.tk; }), 0) +
      '<p class="fine" style="margin-top:8px">Confidence error (lower = the % is more honest)</p>' + spark(L.map(function (e) { return e.cal; })) +
      '<p class="fine" style="margin-top:8px">Live calls: hit rate</p>' + spark(L.map(function (e) { return e.live && e.live.n ? e.live.hit : null; })) +
      '<div class="kv" style="margin-top:8px"><span>Live calls closed</span><span>' + (la.n || 0) + "</span>" + (la.n ? "<span>Hit rate vs model's average</span><span>" + pc(la.hit) + " vs " + pc(la.pred) + "</span><span>Live result</span><span>" + sR(la.R) + "</span>" : "") +
      (f && l && L.length > 1 ? "<span>Picks' average, first → latest scan</span><span>" + sR(f.tk) + " → " + sR(l.tk) + "</span>" : "") + "</div>" +
      '<p class="fine">Live calls are recorded only while the app scans (it re-scans each hour while open). The model itself always learns from the full candle history, so nothing is missed while the app is closed.</p></div>';
  }
  var OPEN_S = {};
  function renderStrat() {
    var v = $("v-strat"), w = ST.wf;
    if (!w || w.reason) { v.innerHTML = '<div class="card"><p>' + (w ? esc(w.reason) : "Run a scan first.") + "</p></div>"; return; }
    var calls = TRACK.filter(function (t) { return (t.tf || "1h") === cfg.tf; });
    var list = w.byS.slice().sort(function (a, b) { return (b.picks.n ? b.picks.avgR : -9) - (a.picks.n ? a.picks.avgR : -9); });
    var on = function (id) { return cfg.strats[id] !== false; };
    var MIN = CE.GATE.min;
    function state(b) { return !on(b.s.id) ? ["off", "Off", "var(--mute)"] : b.nPicks < MIN ? ["learn", "Learning", "#d9a400"] : b.open ? ["on", "Trading", "var(--up)"] : ["paused", "Paused", "var(--dn)"]; }
    function verdict(b, st, la) {
      var n = b.picks.n, t = st[0] === "off" ? "Switched off by you. It still shows setups but never TAKE." :
        st[0] === "learn" ? (n && b.picks.avgR > 0 ? "Promising, but only " + n + " pick" + (n > 1 ? "s" : "") + " so far. Needs " + MIN + " to trust." : n ? "Not convincing yet: its " + n + " picks lose money on average." : "No picks yet on unseen history.") :
        st[0] === "on" ? "Working: its last " + CE.GATE.last + " picks are in profit, so it can give TAKE signals." : "Paused: its recent picks lost money. It switches back on by itself when they recover.";
      if (la.n >= 5) t += la.R >= 0 ? " Live calls agree so far (" + sR(la.R) + ")." : " Live calls disagree so far (" + sR(la.R) + ").";
      return t;
    }
    function side(x) { return x.n ? '<span class="' + (x.R >= 0 ? "up" : "dn") + '">' + x.n + " · " + pc(x.hit) + " won · " + sR(x.R) + "</span>" : '<span class="mute">none yet</span>'; }
    v.innerHTML = '<h2>Strategies, ranked</h2><p class="fine">Ranked by the average result of the model\'s picks on ' + TFC().days + " days of history it never trained on. Tap a strategy for details. Dot: green trading, amber learning, red paused, grey off. ₹ figures: 1R = your risk per trade (" + "₹" + (cfg.risk || 500).toLocaleString("en-IN") + ", in Settings).</p>" +
      '<div class="card" style="padding:2px 14px">' + list.map(function (b, k) {
        var id = b.s.id, mine = calls.filter(function (t) { return t.s === id; }), la = liveAcc(mine), open = mine.filter(function (t) { return !t.res; }).length, st = state(b);
        var L = liveAcc(mine.filter(function (t) { return t.d > 0; })), S = liveAcc(mine.filter(function (t) { return t.d < 0; }));
        var hist = LEARN.filter(function (e) { return e.tf === cfg.tf && e.s && e.s[id]; }).map(function (e) { return e.s[id][0]; });
        var big = b.picks.n ? sR(b.picks.avgR) : "–", cls = b.picks.n ? (b.picks.avgR >= 0 ? "up" : "dn") : "mute";
        return '<details class="srow" data-sid="' + id + '"' + (OPEN_S[id] ? " open" : "") + ' style="border-top:' + (k ? "1px solid var(--line)" : "0") + '">' +
          '<summary style="display:flex;align-items:center;gap:10px;padding:12px 0;cursor:pointer;list-style:none">' +
          '<span aria-label="' + st[1] + '" title="' + st[1] + '" style="width:10px;height:10px;border-radius:50%;flex:none;background:' + st[2] + '"></span>' +
          '<span style="flex:1;min-width:0"><b>' + esc(b.s.name) + '</b><br><span class="fine">' + b.picks.n + " pick" + (b.picks.n === 1 ? "" : "s") + " · live " + (la.n ? sR(la.R) : "–") + "</span></span>" +
          '<b class="' + cls + '" style="font-size:16px;white-space:nowrap">' + big + "</b></summary>" +
          '<div style="padding:0 0 14px">' +
          '<p style="margin:0 0 10px">' + esc(verdict(b, st, la)) + "</p>" +
          '<div style="display:flex;align-items:baseline;gap:8px"><span class="' + cls + '" style="font-size:28px;font-weight:700;white-space:nowrap">' + (b.picks.n ? sRonly(b.picks.avgR) : "–") + "</span>" + (b.picks.n ? '<span class="' + cls + '" style="font-size:18px;font-weight:700;white-space:nowrap">' + sRs(b.picks.avgR) + "</span>" : "") + '</div><p class="fine" style="margin:2px 0 0">avg per pick, on unseen history</p>' +
          '<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:10px">' +
          '<div style="background:var(--chip);border-radius:10px;padding:10px"><div class="fine">Picks won</div><b>' + (b.picks.n ? Math.round(b.picks.win * b.picks.n) + " of " + b.picks.n + " (" + pc(b.picks.win) + ")" : "none") + "</b></div>" +
          '<div style="background:var(--chip);border-radius:10px;padding:10px"><div class="fine">Live calls</div><b>' + (la.n ? la.n + " closed · " + sR(la.R) : "None yet") + "</b>" + (open ? '<div class="fine">' + open + " open</div>" : "") + "</div></div>" +
          '<div class="kv" style="margin-top:10px"><span>Live longs</span>' + side(L) + "<span>Live shorts</span>" + side(S) + "</div>" +
          '<details class="why"><summary>More details</summary><div class="kv">' +
          "<span>Unseen data: every setup</span><span>" + b.all.n + " · " + pc(b.all.win) + " won · " + sR(b.all.avgR) + "</span>" +
          "<span>Taken (switch applied)</span><span>" + (b.taken.n ? b.taken.n + " · " + sR(b.taken.avgR) : "none") + "</span>" +
          "<span>Last " + CE.GATE.last + " picks</span><span>" + (b.recent == null ? "–" : sR(b.recent)) + "</span>" +
          "<span>Live hit rate vs model</span><span>" + (la.n ? pc(la.hit) + " (model said " + pc(la.pred) + ")" : "–") + "</span></div>" +
          '<p class="fine" style="margin-top:10px">Picks\' average result, scan by scan</p>' + spark(hist, 0) +
          '<p class="fine" style="margin-top:10px"><b>From:</b> ' + esc(b.s.from) + "<br><b>Rules:</b> " + esc(b.s.note) + "</p></details>" +
          '<div style="margin-top:10px"><button data-strat="' + id + '">' + (on(id) ? "Turn off" : "Turn on") + "</button></div></div></details>";
      }).join("") + "</div>";
    v.querySelectorAll("details.srow").forEach(function (d) { d.addEventListener("toggle", function () { OPEN_S[d.dataset.sid] = d.open; }); });
  }
  function renderTrack() {
    var v = $("v-track"), done = TRACK.filter(function (t) { return t.res; }), open = TRACK.filter(function (t) { return !t.res; });
    done = done.filter(function (t) { return !t.res.missed; });
    function st(a) { var n = a.length, w = a.filter(function (t) { return t.res.R > 0; }).length, R = a.reduce(function (s, t) { return s + t.res.R; }, 0); return { n: n, w: w, R: R }; }
    var tk = st(done.filter(function (t) { return t.take; })), ot = st(done.filter(function (t) { return !t.take; }));
    /* longs and shorts apart, overall and per strategy, so good longs aren't hidden by losing shorts (or the other way round) */
    var lo = st(done.filter(function (t) { return t.d > 0; })), sh = st(done.filter(function (t) { return t.d < 0; }));
    function cellS(x) { return x.n ? '<span class="' + (x.R >= 0 ? "up" : "dn") + '">' + x.n + " · " + pc(x.w / x.n) + " · " + sR(x.R) + "</span>" : '<span class="mute">–</span>'; }
    var sids = {}; done.forEach(function (t) { sids[t.s] = 1; });
    var sideRows = Object.keys(sids).map(function (id) { var a = done.filter(function (t) { return t.s === id; }); return { id: id, L: st(a.filter(function (t) { return t.d > 0; })), S: st(a.filter(function (t) { return t.d < 0; })) }; })
      .sort(function (x, y) { return (y.L.R + y.S.R) - (x.L.R + x.S.R); });
    var sideCard = done.length ? '<h2>Longs vs shorts</h2><div class="card scroll"><table><tr><th>Strategy</th><th>Longs</th><th>Shorts</th></tr>' +
      '<tr><td><b>All strategies</b></td><td class="num">' + cellS(lo) + '</td><td class="num">' + cellS(sh) + "</td></tr>" +
      sideRows.map(function (r) { return "<tr><td>" + esc(sname(r.id)) + '</td><td class="num">' + cellS(r.L) + '</td><td class="num">' + cellS(r.S) + "</td></tr>"; }).join("") +
      '</table><p class="fine">Closed calls · won % · total R, after costs.</p></div>' : "";
    var bySym = {}; ST.coins.forEach(function (c) { bySym[c.sym] = c.S; });
    function line(t) {
      var r = t.res, R = r ? r.R : null;
      if (!r && (t.s === "prime" || t.tp1 != null) && bySym[t.sym] && (t.tf || "1h") === cfg.tf) { var pn = CE.partsNow(t, bySym[t.sym]); t.holdPct = Math.round(pn.rem * 100); t.openParts = pn.parts || null; }
      var parts = (r && r.parts) || (!r && t.openParts), partTxt = parts && parts.length > 1 || (parts && !r) ? '<br><span class="fine">' + parts.map(function (q) { return esc(q.why) + " " + Math.round(q.fr * 100) + "% @" + px(q.px); }).join(" · ") + "</span>" : "";
      var extra = (r && r.carryR ? '<br><span class="fine">incl. funding ' + sR(-r.carryR) + "</span>" : "") + ((t.tf || "1h") !== cfg.tf ? '<br><span class="fine">' + esc(t.tf || "1h") + " call" + (t.waiting ? " · " + esc(t.waiting) : "") + "</span>" : t.waiting && !r ? '<br><span class="fine">' + esc(t.waiting) + "</span>" : "");
      return "<tr><td><b>" + esc(base(t.sym)) + '</b> <span class="' + (t.d > 0 ? "up" : "dn") + '">' + (t.d > 0 ? "L" : "S") + '</span><br><span class="fine">' + esc(sname(t.s)) + " · " + new Date(t.t).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) + '</span></td><td class="num">' + (t.p != null ? Math.round(t.p * 100) + "%" : "–") + "</td><td>" + (t.take ? "TAKE" : "other") + '</td><td class="num ' + (R == null ? "" : R >= 0 ? "up" : "dn") + '">' + (r ? (r.missed ? "limit not filled" : esc(r.why) + " " + sR(R)) : "open" + (t.holdPct != null && (t.s === "prime" || t.tp1 != null) ? " · hold " + t.holdPct + "%" : "")) + partTxt + extra + "</td></tr>";
    }
    v.innerHTML = "<h2>Recorded calls</h2>" + '<div class="card"><div class="kv"><span>TAKE signals closed</span><span>' + tk.n + (tk.n ? " · " + pc(tk.w / tk.n) + " won · " + sR(tk.R) + " = " + rs(tk.R * cfg.risk) : "") + "</span><span>Other signals closed</span><span>" + ot.n + (ot.n ? " · " + pc(ot.w / ot.n) + " won · " + sR(ot.R) : "") + "</span><span>Still open</span><span>" + open.length + "</span></div>" +
      '<p class="fine">This is the real test: signals recorded live, settled on later candles with the same rules. Trust the app with money only after about 30 closed TAKE signals are positive.</p></div>' +
      sideCard +
      (TRACK.length ? '<div class="card scroll"><table><tr><th>Signal</th><th>Conf.</th><th>Call</th><th>Result</th></tr>' + TRACK.slice(0, 150).map(line).join("") + '</table></div><button id="clrTrack">Clear track record</button>' : '<p class="mute">Nothing tracked yet. TAKE signals are tracked automatically; you can also track any setup from the Signals tab.</p>');
    var c = $("clrTrack"); if (c) c.onclick = function () { if (c.dataset.sure) { TRACK = []; sv("ce_track", TRACK); renderTrack(); } else { c.dataset.sure = 1; c.textContent = "Tap again to delete all tracked signals"; } };
  }
  var FIELDS = {
    setMoney: [["risk", "Risk per trade (₹)", "What one stop-loss costs you. Sets the quantity.", "number", 50, 1000000, 50], ["fx", "₹ per USDT", "Check your exchange's USDT/INR rate.", "number", 50, 200, 0.1], ["lev", "Leverage you use", "Only changes the margin shown.", "number", 1, 50, 1], ["maker", "CoinDCX maker fee %", "Limit orders. Regular level: 0.02%. Lower at VIP levels.", "number", 0, 1, 0.001], ["taker", "CoinDCX taker fee %", "Market and stop orders. Regular level: 0.05%.", "number", 0, 1, 0.001], ["gst", "Add 18% GST on fees", "", "checkbox"], ["slip", "Slippage % per trade", "Extra cost of market orders.", "number", 0, 1, 0.01]],
    setModel: [["coins", "Coins in the watch list", "How many of the most traded USDT pairs to pick when you (re)pick the list.", "number", 8, 60, 1], ["minEV", "Minimum expected value (R)", "Only TAKE setups above this. 0.10R ≈ ₹" + Math.round(0.1 * cfg.risk) + " per trade.", "number", 0, 1, 0.05], ["minP", "Minimum confidence %", "Optional extra filter. 0 = off.", "number", 0, 90, 5], ["shorts", "Include shorts", "", "checkbox"], ["regime", "Regime filter", "Trend strategies only when the market trends (ADX 20+), range strategies only when it ranges (ADX under 25).", "checkbox"], ["background", "Keep scanning in the background", "For a laptop left on: scans every hour even when this window is hidden or minimised. Keep the laptop awake and plugged in.", "checkbox"], ["autoTrack", "Record every call (all strategies)", "Builds each strategy's live record. Off = only TAKE signals are recorded.", "checkbox"]]
  };
  function renderSet() {
    Object.keys(FIELDS).forEach(function (box) {
      $(box).innerHTML = FIELDS[box].map(function (f) { return '<div class="f"><label for="c_' + f[0] + '">' + esc(f[1]) + (f[2] ? "<small>" + esc(f[2]) + "</small>" : "") + "</label>" + (f[3] === "checkbox" ? '<input type="checkbox" id="c_' + f[0] + '"' + (cfg[f[0]] ? " checked" : "") + ">" : '<input type="number" inputmode="decimal" id="c_' + f[0] + '" min="' + f[4] + '" max="' + f[5] + '" step="' + f[6] + '" value="' + esc(cfg[f[0]]) + '">') + "</div>"; }).join("");
    });
    $("setModel").insertAdjacentHTML("afterbegin", '<div class="f"><label for="c_tf">Timeframe<small>Candle size the model trades. 4h and daily cost less in fees per trade and suit trend riding; 1h gives more signals.</small></label><select id="c_tf">' + Object.keys(CE.TF).map(function (k) { return '<option value="' + k + '"' + (k === cfg.tf ? " selected" : "") + ">" + CE.TF[k].label + "</option>"; }).join("") + "</select></div>");
    $("setMoney").insertAdjacentHTML("beforeend", '<div class="f"><label for="c_entry">How you enter<small>Limit entry pays the maker fee. Exits (stop, trailing, time) are counted as market orders. Round trip now: ' + feeRT().toFixed(3) + '% fees + ' + cfg.slip + '% slippage.</small></label><select id="c_entry"><option value="market"' + (cfg.entry === "market" ? " selected" : "") + '>Market order</option><option value="limit"' + (cfg.entry === "limit" ? " selected" : "") + '>Limit order</option></select></div>');
    $("setModel").insertAdjacentHTML("afterbegin", '<div class="f" style="grid-template-columns:minmax(0,1fr)"><label>Fixed watch list (' + (cfg.pinned || []).length + ' coins' + (cfg.pinnedAt ? ', picked by 24h volume on ' + new Date(cfg.pinnedAt).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" }) : "") + ')<small>' + esc((cfg.pinned || []).map(base).join(", ") || "Picked on the first scan.") + (ST.delisted && ST.delisted.length ? " · no longer listed: " + esc(ST.delisted.map(base).join(", ")) : "") + '</small></label><button id="repick" type="button">Re-pick the top ' + cfg.coins + ' by today\'s volume</button></div>');
    $("setStrat").innerHTML = CE.STRATS.map(function (s) { return '<div class="f"><label for="s_' + s.id + '">' + esc(s.name) + "<small>" + esc(s.from) + ": " + esc(s.note) + '</small></label><input type="checkbox" id="s_' + s.id + '"' + (cfg.strats[s.id] !== false ? " checked" : "") + "></div>"; }).join("");
  }
  var reT = null;
  function onSet(e) {
    var id = e.target.id || ""; if (!/^[cs]_/.test(id)) return;
    var k = id.slice(2);
    if (k === "tf") { cfg.tf = e.target.value; saveCfg(); ST.wf = null; ST.live = []; ST.coins = []; prog("Timeframe changed to " + TFC().label + ". Loading new data…"); scan(); return; }
    if (k === "entry") cfg.entry = e.target.value;
    else if (id[0] === "s") cfg.strats[k] = e.target.checked;
    else if (e.target.type === "checkbox") cfg[k] = e.target.checked;
    else { var f = FIELDS.setMoney.concat(FIELDS.setModel).filter(function (x) { return x[0] === k; })[0], val = +e.target.value; if (!(val >= f[4] && val <= f[5])) return; cfg[k] = val; }
    saveCfg();
    if (/^(entry|maker|taker|gst|slip)$/.test(k)) { var y = window.scrollY; renderSet(); window.scrollTo(0, y); }
    if (k === "coins") { prog("Coins changed: press Scan now to load the new data."); return; }
    clearTimeout(reT); reT = setTimeout(function () { if (ST.coins.length && !ST.busy) { prog("Re-testing with new settings…", 0.5); setTimeout(function () { recompute(); render(); }, 30); } }, 600);
  }

  var VIEW = "neo";
  function render() {
    ["neo", "sig", "strat", "model", "track", "set"].forEach(function (k) { $("v-" + k).hidden = k !== VIEW; });
    if (VIEW === "neo") { if (window.NEO) NEO.show(); } else if (VIEW === "sig") renderSig(); else if (VIEW === "strat") renderStrat(); else if (VIEW === "model") renderModel(); else if (VIEW === "track") renderTrack();
  }

  /* ------------------------------------------------------------ wiring */
  $("go").onclick = scan;
  $("tabs").onclick = function (e) { var b = e.target.closest("button"); if (!b) return; VIEW = b.dataset.v; Array.prototype.forEach.call($("tabs").children, function (x) { x.setAttribute("aria-pressed", x === b); }); if (VIEW === "set") renderSet(); render(); window.scrollTo(0, 0); };
  $("v-sig").onclick = function (e) { var b = e.target.closest("[data-track]"); if (!b) return; var x = ST.live.filter(function (y) { return sigId(y) === b.dataset.track; })[0]; if (x && track(x, "manual")) { b.disabled = true; b.textContent = "Tracking"; } };
  $("v-set").addEventListener("change", onSet);
  $("v-set").addEventListener("click", function (e) { if (e.target.id !== "repick") return; cfg.repick = true; saveCfg(); e.target.textContent = "Re-picking on this scan…"; scan(); });
  $("v-strat").onclick = function (e) { var b = e.target.closest("[data-strat]"); if (!b) return; var id = b.dataset.strat; cfg.strats[id] = cfg.strats[id] === false; saveCfg(); prog("Re-testing without/with " + sname(id) + "…", 0.5); setTimeout(function () { recompute(); render(); }, 30); };
  $("alerts").onclick = function () { if (!("Notification" in window)) { $("alerts").textContent = "Alerts not supported in this browser"; return; } Notification.requestPermission().then(function (p) { $("alerts").textContent = p === "granted" ? "Alerts are on" : "Alerts blocked in browser settings"; }); };
  $("wipe").onclick = function () { idbClear().then(function () { $("wipe").textContent = "Cache cleared"; }); };
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(function () {});
  window.CEAPP = { ST: ST, scan: scan, recompute: recompute, render: render, cfg: cfg, SOURCES: SOURCES };
  render();
  if (ld("ce_last", null)) scan(); /* returning user: refresh straight away */
})();
