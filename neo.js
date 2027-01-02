/* Neo tab: paper calls from Neo (built on the open-source NostalgiaForInfinity strategy), made by the laptop (lab/neo.py in the agent)
   and published to this repo's neo-data branch. This file only reads and shows them; live P&L uses public prices. */
(function () {
  "use strict";
  var URL_ = "https://raw.githubusercontent.com/jineshveera-web/crypto-edge-app/neo-data/neo.json";
  var FEE_RT = 0.168; /* % round trip: CoinDCX taker 0.05% x2 + 18% GST + slippage, same as Neo's replay */
  var D = null, PX = {}, err = "", busy = false, lastLoad = 0, pxAt = 0, timer = null;
  var $ = function (id) { return document.getElementById(id); };
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function px(p) { return p == null ? "–" : p >= 1000 ? p.toFixed(1) : p >= 10 ? p.toFixed(3) : p >= 1 ? p.toFixed(4) : p.toPrecision(4); }
  function pct(x, d) { return x == null || isNaN(x) ? "–" : (x >= 0 ? "+" : "") + x.toFixed(d == null ? 2 : d) + "%"; }
  function cls(x) { return x == null ? "" : x >= 0 ? "up" : "dn"; }
  function when(t) { return new Date(t).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); }
  function ago(t) { var m = Math.round((Date.now() - t) / 60000); return m < 1 ? "just now" : m < 60 ? m + " min ago" : m < 2880 ? Math.round(m / 60) + " h ago" : Math.round(m / 1440) + " days ago"; }
  function dur(h) { return h == null ? "–" : h < 48 ? Math.round(h) + "h" : (h / 24).toFixed(1) + " days"; }
  function getJ(u) {
    var ctl = new AbortController(), to = setTimeout(function () { ctl.abort(); }, 15000);
    return fetch(u, { signal: ctl.signal, cache: "no-store" }).then(function (r) { if (r.status === 404) return null; if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); }).finally(function () { clearTimeout(to); });
  }
  /* live prices: Bybit USDT perpetuals, Binance spot if Bybit is unreachable */
  function prices() {
    if (Date.now() - pxAt < 30000) return Promise.resolve();
    function put(list) { list.forEach(function (t) { PX[t[0]] = t[1]; }); pxAt = Date.now(); }
    return getJ("https://api.bybit.com/v5/market/tickers?category=linear").then(function (j) { put(j.result.list.map(function (t) { return [t.symbol, +t.lastPrice]; })); })
      .catch(function () { return getJ("https://data-api.binance.vision/api/v3/ticker/price").then(function (l) { put(l.map(function (t) { return [t.symbol, +t.price]; })); }); })
      .catch(function () {});
  }
  function live(c) {
    var p = PX[c.coin + "USDT"] || PX[c.coin.replace(/^1000+/, "") + "USDT"];
    if (!p) return { p: c.last, pnl: c.pnl, src: "laptop" };
    if (!PX[c.coin + "USDT"]) p = p * 1000; /* 1000PEPE-style contracts priced per 1000 */
    var lv = c.lev || 1, r = ((p / c.entry - 1) * 100 * (c.side === "short" ? -1 : 1) - FEE_RT) * lv;
    return { p: p, pnl: r, src: "live" };
  }
  function load(force) {
    if (busy || (!force && Date.now() - lastLoad < 60000)) return Promise.resolve();
    busy = true;
    return getJ(URL_ + "?t=" + Date.now()).then(function (j) { D = j; err = ""; lastLoad = Date.now(); })
      .catch(function (e) { err = "Couldn't load Neo's calls (" + e.message + "). Check the connection."; })
      .then(prices).then(function () { busy = false; render(); });
  }

  function statsHTML(s) {
    if (!s.closed) return '<p class="fine">No closed calls yet. Neo usually holds a trade from a few hours to several days, so the first results take a while.</p>';
    return '<div class="lv"><div><span>Closed calls</span><b>' + s.closed + '</b></div><div><span>Won</span><b>' + s.win.toFixed(0) + '%</b></div><div><span>Avg per call</span><b class="' + cls(s.avg) + '">' + pct(s.avg) + "</b></div>" +
      '<div><span>Sum of calls</span><b class="' + cls(s.total) + '">' + pct(s.total, 1) + '</b></div><div><span>Worst call</span><b class="' + cls(s.worst) + '">' + pct(s.worst, 1) + '</b></div><div><span>Avg hold</span><b>' + dur(s.held_h) + "</b></div></div>" +
      '<div class="lv"><div><span>Profit on paper</span><b class="' + cls(s.total) + '">' + rsS(stake() * s.total / 100) + '</b></div><div><span>Paper wallet</span><b>' + rs(wallet()) + "</b></div><div><span>Per call</span><b>" + rs(stake()) + "</b></div></div>" +
      '<p class="fine">' + (LEV === 2 ? "<b>Showing the 2x copy</b> (switch to 1x above). " : "") + 'After CoinDCX fees, GST and slippage. Up to 6 calls at once, each with a sixth of the wallet.</p>';
  }
  function openCard(c) {
    var L = live(c), held = (Date.now() - c.opened) / 3600000;
    return '<div class="card sig"><div class="top"><div><div class="sym">' + esc(c.coin) + ' <span class="side ' + (c.side === "short" ? "S" : "L") + '">' + (c.side === "short" ? "SHORT" : "LONG") + "</span>" + ((c.lev || 1) > 1 ? ' <span class="side" style="background:var(--chip);color:inherit">' + c.lev + "x</span>" : "") + "</div>" +
      '<p class="fine">' + esc(c.mode) + (c.tag ? " · recipe " + esc(c.tag) : "") + " · opened " + when(c.opened) + (c.late ? " · spotted late (laptop was off)" : "") + "</p></div>" +
      '<div class="conf"><div class="p ' + cls(L.pnl) + '" style="font-size:26px">' + pct(L.pnl) + '</div><div class="fine">' + (L.src === "live" ? "live, after fees" : "at last laptop update") + ((c.lev || 1) > 1 ? " · at " + c.lev + "x" : "") + "</div></div></div>" +
      '<div class="lv"><div><span>Entry</span><b>' + px(c.entry) + '</b></div><div><span>Now</span><b>' + px(L.p) + '</b></div><div><span>Held</span><b>' + dur(held) + "</b></div></div></div>";
  }
  /* paper wallet for the rupee amounts: split across Neo's 6 trade slots */
  var OPENC = {};
  function wallet() { var w = 60000; try { w = +localStorage.getItem("neo_wallet") || 60000; } catch (e) {} return w; }
  function stake() { return wallet() / 6; }
  function rs(x) { return (x < 0 ? "−₹" : "₹") + Math.abs(Math.round(x)).toLocaleString("en-IN"); }
  function rsS(x) { return (x >= 0 ? "+" : "") + rs(x); }
  function tm(t) { return new Date(t).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); }
  function why(c) {
    var r = (c.exit_reason || "").toLowerCase(), up = c.pnl > 0, sh = c.side === "short";
    if (/doom/.test(r)) return "Cut the loss (emergency stop)";
    if (/exit_profit_.*_t_\d+_\d+|_m\b/.test(r)) return up ? "Sold after giving back part of its peak profit" : "Sold after a pullback from its peak";
    if (/stoploss|stop_loss|_sl_|stop loss/.test(r)) return up ? "Stop moved into profit, then hit" : "Cut the loss (stop)";
    if (/trailing/.test(r)) return "Locked in profit as the move faded";
    if (/derisk/.test(r)) return up ? "Took profit to reduce risk after a long hold" : "Reduced risk after a long hold";
    if (/_d_\d/.test(r)) return up ? "Took a small profit in a downtrend" : "Downtrend exit";
    if (/_w_\d/.test(r)) return "Took profit at the top of its range";
    if (/_[ou]_\d/.test(r)) return up ? (sh ? "Took profit as the drop lost momentum" : "Took profit as the bounce lost momentum") : "Momentum exit";

    if (/roi/.test(r)) return "Time-based profit target reached";
    if (/force/.test(r)) return "Closed at the end of a test window";
    return up ? (sh ? "Took profit after the drop" : "Took profit after the bounce") : "Exit rule fired at a loss";
  }
  function closedRow(c) {
    var k = esc(c.id), open = !!OPENC[c.id], st = stake(), qty = st * (c.lev || 1) / c.entry, prof = st * c.pnl / 100;
    var row = '<tr class="nrow" data-cid="' + k + '" tabindex="0" role="button" aria-expanded="' + open + '" style="cursor:pointer"><td><b>' + esc(c.coin) + '</b> <span class="' + (c.side === "short" ? "dn" : "up") + '">' + (c.side === "short" ? "S" : "L") + '</span><br><span class="fine">' + esc(c.mode) + " · " + when(c.closed || c.opened) + "</span></td>" +
      '<td class="num">' + dur(c.held_h) + '</td><td class="num ' + cls(c.pnl) + '">' + pct(c.pnl) + (c.changed ? '<br><span class="fine">replay differs</span>' : "") + ' <span class="fine">' + (open ? "▴" : "▾") + "</span></td></tr>";
    if (!open) return row;
    var tile = function (a, b, cl) { return '<div style="background:var(--chip);border-radius:10px;padding:8px 10px"><div class="fine">' + a + '</div><b class="' + (cl || "") + '">' + b + "</b></div>"; };
    return row + '<tr><td colspan="3" style="padding:0 0 12px"><div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px">' +
      tile((c.side === "short" ? "Sold" : "Bought") + " · " + tm(c.opened), px(c.entry)) +
      tile((c.side === "short" ? "Bought back" : "Sold") + " · " + (c.closed ? tm(c.closed) : "–"), px(c.exit)) +
      tile((prof >= 0 ? "Profit" : "Loss") + " on " + rs(st), rsS(prof), cls(prof)) +
      tile("Quantity", (qty >= 100 ? Math.round(qty).toLocaleString("en-IN") : qty.toPrecision(3)) + " " + esc(c.coin)) +
      '</div><p class="fine" style="margin:8px 0 0">Why it closed: ' + esc(why(c)) + " · fees ≈ " + rs(st * FEE_RT / 100) + " included" + (c.tag ? " · recipe " + esc(c.tag) : "") + (c.late ? " · spotted late" : "") + "</p></td></tr>";
  }
  /* the Neo tab holds two paper strategies: Neo's calls and the weekly trend basket */
  var SUB = "neo";
  try { SUB = localStorage.getItem("neo_sub") || "neo"; } catch (e) {}
  function toggle() {
    var b = function (k, t) { return '<button data-sub="' + k + '" aria-pressed="' + (SUB === k) + '" style="flex:1;padding:8px;border-radius:10px;border:1px solid var(--line);background:' + (SUB === k ? "var(--chip)" : "transparent") + ';font-weight:' + (SUB === k ? 700 : 500) + '">' + t + "</button>"; };
    return '<div style="display:flex;gap:8px;margin:4px 0 10px">' + b("neo", "Neo") + b("basket", "Basket") + b("copy", "Copy") + b("mod", "Mod") + "</div>";
  }
  /* Mod Strategies: the app's strategies on 4h with fixed exits, paper (lab/mod.js on the laptop) */
  function modStake() { var w = 1000; try { w = +localStorage.getItem("neo_mod_stake") || 1000; } catch (e) {} return w; }
  function modHTML() {
    var M = D && D.mod;
    if (!M) return "<h2>Mod Strategies</h2>" + '<div class="card"><p><b>Not started yet.</b></p><p class="fine">The laptop starts it at its next Neo wake-up after this update. New trades come on each 4-hour candle (05:30, 09:30, 13:30, 17:30, 21:30 and 01:30 IST).</p></div>';
    var st = modStake(), ru = M.rules || {}, lo = ru.long || {}, sh = ru.short || {};
    var tile = function (t, x) {
      if (!x || !x.n) return '<div><span>' + t + '</span><b>–</b><span class="fine">no closed trades yet</span></div>';
      return '<div><span>' + t + '</span><b class="' + cls(x.sum) + '">' + rsS(st * x.sum / 100) + '</b><span class="fine">' + x.n + " closed · " + x.won + " won / " + (x.n - x.won) + " lost · avg " + pct(x.avg) + "</span></div>";
    };
    var livePx = function (p) { var q = PX[p.coin + "USDT"] || (PX[p.coin.replace(/^1000+/, "") + "USDT"] ? PX[p.coin.replace(/^1000+/, "") + "USDT"] * 1000 : null); return q && p.last && Math.abs(q / p.last - 1) < 0.3 ? q : p.last; }; /* a live price far from the laptop's is a different contract: ignore it */
    var orow = function (p) {
      var q = livePx(p), mv = (q / p.entry - 1) * 100 * p.d;
      return "<tr><td><b>" + esc(p.coin) + '</b> <span class="' + (p.d < 0 ? "dn" : "up") + '">' + (p.d < 0 ? "S" : "L") + '</span><br><span class="fine">' + esc(p.name) + " · " + when(p.t_in) + '</span></td><td class="num">' + px(p.entry) + '<br><span class="fine">+' + p.tpp + "% / −" + p.slp + '%</span></td><td class="num ' + cls(mv) + '">' + pct(mv) + '<br><span class="fine">' + rsS(st * (mv - FEE_RT) / 100) + "</span></td></tr>";
    };
    var why = { target: "target", stop: "stop", time: "time limit" };
    var crow = function (c) {
      return "<tr><td><b>" + esc(c.coin) + '</b> <span class="' + (c.d < 0 ? "dn" : "up") + '">' + (c.d < 0 ? "S" : "L") + '</span><br><span class="fine">' + esc(c.name) + " · " + when(c.t_out) + '</span></td><td class="num">' + esc(why[c.why] || c.why) + '<br><span class="fine">' + dur((c.t_out - c.t_in) / 3600000) + '</span></td><td class="num ' + cls(c.pct) + '">' + pct(c.pct) + '<br><span class="fine">' + rsS(st * c.pct / 100) + "</span></td></tr>";
    };
    var bys = (M.by_strategy || []).map(function (x) { return "<tr><td>" + esc(x.name) + '</td><td class="num">' + x.n + '</td><td class="num">' + x.win.toFixed(0) + '%</td><td class="num ' + cls(x.avg) + '">' + pct(x.avg) + "</td></tr>"; }).join("");
    var a = M.all || {};
    return "<h2>Mod Strategies</h2>" +
      '<div class="verdict ok"><b class="big ' + cls(a.sum || 0) + '">' + (a.n ? pct(a.avg) + " a trade | " + rsS(st * a.sum / 100) : "No closed trades yet") + '</b><p class="fine">Since ' + when(M.start) + ", paper, " + rs(st) + " per trade, after costs. " + (a.n ? a.n + " closed: " + a.targets + " hit the target, " + a.stops + " the stop. " : "") + M.n_open + " open. Updated " + (M.as_of ? ago(M.as_of) : "–") + ".</p></div>" +
      '<div class="lv">' + tile("Longs (target +" + lo.tp + "%, stop −" + lo.sl + "%)", M.long) + tile("Shorts (target +" + sh.tp + "%, stop −" + sh.sl + "%)", M.short) + "</div>" +
      '<p class="fine" style="display:flex;align-items:center;gap:8px;margin:6px 0">Per trade (₹) <input id="modStake" type="number" inputmode="numeric" min="100" step="100" value="' + st + '" style="width:110px;padding:6px;border-radius:8px;border:1px solid var(--line)"></p>' +
      (!(M.open || []).length && !(a.n) ? '<p class="fine">No signal since the start yet. Signals are checked at each 4-hour close (01:30, 05:30, 09:30, 13:30, 17:30, 21:30 IST); a new trade shows here about an hour after the close, entered at that candle\'s open.</p>' : "") +
      ((M.open || []).length ? "<h2>Open (" + M.n_open + ')</h2><div class="card scroll"><table><tr><th>Coin · strategy</th><th>Entry · exits</th><th>Now</th></tr>' + M.open.map(orow).join("") + "</table></div>" : "") +
      ((M.closed || []).length ? '<details class="card why"><summary>Closed trades (last ' + M.closed.length + ')</summary><div class="scroll"><table><tr><th>Coin</th><th>Exit</th><th>Result</th></tr>' + M.closed.map(crow).join("") + "</table></div></details>" : "") +
      (bys ? '<details class="card why"><summary>By strategy</summary><div class="scroll"><table><tr><th>Strategy</th><th>Trades</th><th>Won</th><th>Avg</th></tr>' + bys + "</table></div></details>" : "") +
      '<details class="card why"><summary>How Mod Strategies works</summary><p class="fine">Every app strategy on 4-hour candles, on Neo\'s 80 coins, entering at the open after the signal. Longs: take profit ' + lo.tp + "%, stop " + lo.sl + "%. Shorts: take profit " + sh.tp + "%, stop " + sh.sl + "%. Each strategy\'s own time limit, one trade per strategy per coin at a time, costs 0.168% per round trip and funding. In the backtest, shorts with these exits made +0.06% a trade before 2026 and +0.20% in 2026; longs lost at every stop tested. The exits can be changed on request; a change applies to new trades.</p></details>";
  }
  /* copy wallets: the average position of steady Hyperliquid traders, on CoinDCX coins (lab/copytrade.py) */
  function copyHTML() {
    var C = D && D.copy, S = C && C.smart, N = C && C.naive, ch = (C && C.choosing) || {};
    if (!S) {
      var msg = !C ? "The laptop starts this at its next Neo wake-up after this update." :
        ch.pending ? "Checking the weekly history of " + ch.cands + " candidate wallets (" + (ch.cands - ch.pending) + " done). It takes about half an hour, then it starts copying." :
        "Waiting for the first wallet list.";
      return "<h2>Copy wallets</h2>" + '<div class="card"><p><b>Not started yet.</b></p><p class="fine">' + esc(msg) + "</p></div>";
    }
    var st = wallet(), eqR = st * S.equity_pct / 100;
    var pos = S.positions || [];
    var row = function (p) {
      var mv = (p.px / p.px0 - 1) * 100 * (p.w > 0 ? 1 : -1);
      return "<tr><td><b>" + esc(p.coin) + '</b> <span class="' + (p.w < 0 ? "dn" : "up") + '">' + (p.w < 0 ? "S" : "L") + '</span><br><span class="fine">wallets: ' + p.longs + " long · " + p.shorts + " short" + (p.longs && p.shorts ? " → net " + (p.w > 0 ? "long" : "short") : "") + '</span></td><td class="num">' + (Math.abs(p.w) * 100).toFixed(1) + '%<br><span class="fine">' + rs(Math.abs(p.w) * st) + '</span></td><td class="num">' + px(p.px0) + '</td><td class="num ' + cls(mv) + '">' + pct(mv) + '<br><span class="fine ' + cls(p.pnl_pct) + '">' + rsS(st * p.pnl_pct / 100) + "</span></td></tr>";
    };
    var cl = (S.closed || []).map(function (t) {
      var mv = (t.px1 / t.px0 - 1) * 100 * (t.side === "short" ? -1 : 1);
      return "<tr><td><b>" + esc(t.coin) + '</b> <span class="' + (t.side === "short" ? "dn" : "up") + '">' + (t.side === "short" ? "S" : "L") + '</span><br><span class="fine">' + when(t.t0) + " → " + when(t.t1) + '</span></td><td class="num">' + dur((t.t1 - t.t0) / 3600000) + '</td><td class="num ' + cls(mv) + '">' + pct(mv) + '<br><span class="fine ' + cls(t.pnl_pct) + '">' + rsS(st * t.pnl_pct / 100) + "</span></td></tr>";
    }).join("");
    var rej = Object.keys(ch.rejected || {}).map(function (k) { return esc(k) + " " + ch.rejected[k]; }).join(" · ");
    var w = (C.wallets || []).map(function (x) { return "<tr><td>" + esc(x.addr) + '</td><td class="num">' + (x.up != null ? x.up + "/12" : "–") + '</td><td class="num">' + (x.dd != null ? x.dd + "%" : "–") + '</td><td class="num ' + cls(x.hold) + '">' + pct(x.hold, 1) + "</td></tr>"; }).join("");
    return "<h2>Copy wallets</h2>" +
      '<div class="verdict ok"><b class="big ' + cls(S.equity_pct) + '">' + pct(S.equity_pct) + " | " + rsS(eqR) + '</b><p class="fine">Since ' + when(S.start) + " on a " + rs(st) + " paper wallet, after costs (" + pct(-S.fees_pct) + " in fees so far). " +
      S.invested + "% of the wallet in trades now, " + S.n_trades + " closed" + (S.win_pct != null ? ", " + S.win_pct + "% won" : "") + ". Updated " + ago(S.as_of) + ".</p></div>" +
      (N ? '<div class="lv"><div><span>Steady wallets</span><b class="' + cls(S.equity_pct) + '">' + pct(S.equity_pct) + '</b></div><div><span>Last month\'s top 25</span><b class="' + cls(N.equity_pct) + '">' + pct(N.equity_pct) + '</b></div><div><span>Difference</span><b class="' + cls(S.equity_pct - N.equity_pct) + '">' + pct(S.equity_pct - N.equity_pct) + "</b></div></div>" +
        '<p class="fine">The second book copies the 25 wallets with the biggest profit last month, with no other checks, to see whether choosing steady traders really helps.</p>' : "") +
      (pos.length ? "<h2>Holding now (" + pos.length + ')</h2><p class="fine">One net position per coin (L long, S short): where the wallets we follow disagree, we hold the side with more money behind it.</p><div class="card scroll"><table><tr><th>Coin · our side</th><th>Size</th><th>Entry</th><th>Move · P&amp;L</th></tr>' + pos.map(row).join("") + "</table></div>" : '<p class="fine">No positions right now: the wallets followed are mostly in cash or in coins CoinDCX doesn\'t list.</p>') +
      (cl ? '<details class="card why"><summary>Closed trades (last ' + (S.closed || []).length + ')</summary><div class="scroll"><table><tr><th>Coin</th><th>Held</th><th>Move · P&amp;L</th></tr>' + cl + "</table></div></details>" : "") +
      (w ? '<details class="card why"><summary>Wallets followed (' + (C.wallets || []).length + ')</summary><p class="fine">Chosen ' + (ch.chosen_at ? when(ch.chosen_at) : "–") + ": " + (ch.passed || 0) + " of " + (ch.cands || 0) + " candidates passed" + (ch.board_n ? " (from " + ch.board_n.toLocaleString("en-IN") + " accounts)" : "") + ". Rejected: " + (rej || "none") + '.</p><div class="scroll"><table><tr><th>Wallet</th><th>Weeks up</th><th>Worst fall</th><th>Last 4 weeks</th></tr>' + w + "</table></div></details>" : "") +
      '<details class="card why"><summary>How copy wallets works</summary><p class="fine">' + esc(C.rule || "") + " Paper only. Research on copy trading warns that last month's top traders usually do much worse the month after, so this is judged on its forward results alone.</p></details>";
  }
  function basketHTML() {
    var B = D && D.basket;
    if (!B) return "<h2>Trend basket</h2>" + '<div class="card"><p><b>Not started yet.</b></p><p class="fine">The laptop starts the basket at its next Neo wake-up after this update, then rebalances every Monday at 05:30 IST.</p></div>';
    var live = function (p) { var q = PX[p.coin + "USDT"] || PX[p.coin.replace(/^1000+/, "") + "USDT"] * (PX[p.coin + "USDT"] ? 1 : 1000); return q && isFinite(q) ? (q / p.px - 1) * 100 * (p.w > 0 ? 1 : -1) : null; };
    var pos = B.positions || [], longs = pos.filter(function (p) { return p.w > 0; }), shorts = pos.filter(function (p) { return p.w < 0; });
    var wk = 0, n = 0; pos.forEach(function (p) { var r = live(p); if (r != null) { wk += Math.abs(p.w) * r; n++; } });
    var st = stake() * 6, eqR = st * B.equity_pct / 100;
    var row = function (p) { var r = live(p); return "<tr><td><b>" + esc(p.coin) + '</b></td><td class="num">' + (Math.abs(p.w) * 100).toFixed(1) + '%</td><td class="num">' + px(p.px) + '</td><td class="num ' + cls(r) + '">' + pct(r) + "</td></tr>"; };
    var tbl = function (list, title) { return list.length ? "<h2>" + title + " (" + list.length + ')</h2><div class="card scroll"><table><tr><th>Coin</th><th>Weight</th><th>Entry</th><th>Since entry</th></tr>' + list.map(row).join("") + "</table></div>" : ""; };
    return "<h2>Trend basket</h2>" +
      '<div class="verdict ok"><b class="big ' + cls(B.equity_pct) + '">' + pct(B.equity_pct) + " | " + rsS(eqR) + '</b><p class="fine">Since ' + when(B.start) + " on a " + rs(st) + " paper wallet, after costs, as of the last daily close. This week so far (live): <b class=\"" + cls(wk) + "\">" + (n ? pct(wk) : "–") + "</b>. Next rebalance " + when(B.next) + ".</p></div>" +
      tbl(longs, "Long") + tbl(shorts, "Short") +
      ((B.rebalances || []).length ? '<details class="card why"><summary>Weekly rebalances</summary>' + B.rebalances.map(function (r) { return "<div><span>" + when(r.t) + (r.week_pct != null ? ' · <b class="' + cls(r.week_pct) + '">' + pct(r.week_pct) + "</b>" : " · started") + '<br><span class="fine">Long ' + esc(r.longs.join(", ")) + "<br>Short " + esc(r.shorts.join(", ")) + "</span></span></div>"; }).join("") + "</details>" : "") +
      '<details class="card why"><summary>How the basket works</summary><p class="fine">' + esc(B.rule || "") + " Backtest on 78 CoinDCX coins, Jul 2024 to Jan 2027: +30% a year, deepest fall 23%, 6 of 11 quarters up. It holds both sides, so it doesn't need the market to rise.</p></details>";
  }
  var LEV = 1;
  try { LEV = +localStorage.getItem("neo_lev") || 1; } catch (e) {}
  function levToggle() {
    var b = function (k) { return '<button data-lev="' + k + '" aria-pressed="' + (LEV === k) + '" style="padding:5px 14px;border-radius:999px;border:1px solid var(--line);background:' + (LEV === k ? "var(--chip)" : "transparent") + ';font-weight:' + (LEV === k ? 700 : 500) + '">' + k + "x</button>"; };
    var x2 = D && D.x2;
    return '<div style="display:flex;gap:6px;align-items:center;margin:0 0 4px"><span class="fine" style="margin-right:4px">Leverage</span>' + b(1) + b(2) + "</div>" +
      (LEV === 2 ? '<p class="fine" style="margin:0 0 6px">The same strategy at 2x, tracked separately' + (x2 && x2.since ? " since " + when(x2.since) : "") + ". Exits can differ from 1x, because Neo\'s rules look at the profit on the stake.</p>" : "");
  }
  function render() {
    var v = $("v-neo"); if (!v || v.hidden) return;
    if (SUB === "basket") { v.innerHTML = toggle() + basketHTML(); return; }
    if (SUB === "copy") { v.innerHTML = toggle() + copyHTML(); return; }
    if (SUB === "mod") { v.innerHTML = toggle() + modHTML(); return; }
    renderNeo(v);
    if (D) v.insertAdjacentHTML("afterbegin", levToggle());
    v.insertAdjacentHTML("afterbegin", toggle());
  }
  function renderNeo(v) {
    if (!D) {
      v.innerHTML = "<h2>Neo</h2>" + (err ? '<p class="dn">' + esc(err) + "</p>" : "") + '<div class="card"><p><b>' + (busy || !lastLoad && !err ? "Loading Neo's calls…" : "Neo hasn't published any calls yet.") + "</b></p>" +
        '<p class="fine">Neo runs its newest version every 5 minutes on the laptop, on the 80 most traded CoinDCX futures, and posts its calls here and on Telegram. It starts once the strategy lab is set up on the laptop (laptop-lab.ps1 -Setup).</p></div>';
      return;
    }
    var X = LEV === 2 && D.x2 ? D.x2 : D;
    var s = X.stats || {}, ver = D.version || {}, stale = Date.now() - D.updated > 30 * 60000, op = X.open || [], cl = X.closed || [];
    var lt = D.latest && ver.version && D.latest.version !== ver.version ? '<p class="fine">Newer version ' + esc(D.latest.version) + " is out; Neo switches to it at its next weekly switch.</p>" : "";
    v.innerHTML = "<h2>Neo</h2>" + (err ? '<p class="dn">' + esc(err) + "</p>" : "") +
      '<div class="verdict' + (stale ? "" : " ok") + '"><b class="big">' + (LEV === 2 ? "2x · " : "") + (stale ? "Laptop hasn't updated Neo for " + ago(D.updated).replace(" ago", "") : op.length ? op.length + " open call" + (op.length > 1 ? "s" : "") : "No open calls right now") + "</b>" +
      '<p class="fine">' + "Neo " + esc(ver.version || "") + " · " + (ver.coins || "?") + " coins · running since " + (ver.since ? when(ver.since) : "–") + " · updated " + ago(D.updated) +
      (stale ? ". The laptop may be asleep, off or offline; calls continue when it's back (missed ones show as spotted late)." : "") + "</p>" + lt + "</div>" +
      '<div class="card">' + statsHTML(s) + (s.vanished ? '<p class="fine">' + s.vanished + " call" + (s.vanished > 1 ? "s" : "") + " vanished from a later replay (Neo's small look-ahead leak at work); they're left out of the results.</p>" : "") + "</div>" +
      (op.length ? "<h2>Open calls (" + op.length + ")</h2>" + '<p class="fine">Neo sets no fixed stop or target: it sells when its own exit rules fire, usually a small profit after a bounce. Neo posts each close here and on Telegram.</p>' + op.map(openCard).join("") : "") +
      "<h2>Closed calls</h2>" + (cl.length ? '<div class="card scroll"><table><tr><th>Call</th><th>Held</th><th>Result</th></tr>' + cl.map(closedRow).join("") + "</table></div>" : '<p class="mute">None yet.</p>') +
      ((D.events || []).length ? '<details class="card why"><summary>Recent activity</summary>' + D.events.map(function (e) { return "<div><span>" + esc(e.text) + '</span><span class="fine" style="flex:none">' + ago(e.t) + "</span></div>"; }).join("") + "</details>" : "") +
      '<details class="card why"><summary>Paper wallet for ₹ amounts</summary><p class="fine">Neo\'s ₹ figures assume this wallet, split across its 6 trade slots. Paper only: change it to match what you\'d really put in.</p><label class="fine" for="neoWallet">Wallet (₹)</label><input id="neoWallet" type="number" inputmode="numeric" min="1000" step="1000" value="' + wallet() + '"></details>' +
      '<details class="card why"><summary>What Neo is</summary><p class="fine">Neo replays its newest version on the latest finished 5-minute candles every 5 minutes. It buys sharp dips and sells after small bounces, and takes rare big losses. Calls are paper only: ' + esc(D.settings || "") + ". Every call is recorded the first time Neo sees it and never rewritten. When a new version comes out, Neo switches to it at most once a week and finishes the old version's open calls first. Versions so far: " +
      (D.segments || []).map(function (g) { return esc(g.version) + " from " + when(g.since); }).join(", ") + ".</p></details>" +
      (ver.list && ver.list.length ? '<details class="card why"><summary>Coins Neo watches (' + ver.list.length + ")</summary><p class=\"fine\">The most traded CoinDCX USDT futures over the last 7 days, by dollar volume, most traded first (crypto only: no stocks, gold, oil or stablecoins). The list is refreshed each time Neo starts a new version or every 10 days.</p><p>" + ver.list.map(esc).join(", ") + "</p></details>" : "");
  }
  var wired = false;
  function wire() {
    var v = $("v-neo"); if (!v || wired) return; wired = true;
    function tog(e) { var r = e.target.closest && e.target.closest("tr.nrow"); if (!r) return; var id = r.getAttribute("data-cid"); OPENC[id] = !OPENC[id]; render(); }
    v.addEventListener("click", tog);
    v.addEventListener("click", function (e) { var b = e.target.closest && e.target.closest("button[data-lev]"); if (!b) return; LEV = +b.getAttribute("data-lev"); try { localStorage.setItem("neo_lev", LEV); } catch (x) {} render(); });
    v.addEventListener("click", function (e) { var b = e.target.closest && e.target.closest("button[data-sub]"); if (!b) return; SUB = b.getAttribute("data-sub"); try { localStorage.setItem("neo_sub", SUB); } catch (x) {} render(); });
    v.addEventListener("keydown", function (e) { if ((e.key === "Enter" || e.key === " ") && e.target.closest && e.target.closest("tr.nrow")) { e.preventDefault(); tog(e); } });
    v.addEventListener("change", function (e) { if (e.target.id === "modStake") { try { localStorage.setItem("neo_mod_stake", Math.max(100, Math.round(+e.target.value || 1000))); } catch (x) {} render(); return; } if (e.target.id !== "neoWallet") return; var w = Math.max(1000, Math.round(+e.target.value || 60000)); try { localStorage.setItem("neo_wallet", w); } catch (x) {} render(); });
  }
  function show() {
    wire();
    render();
    load(false);
    if (!timer) timer = setInterval(function () { var v = $("v-neo"); if (v && !v.hidden && !document.hidden) { pxAt = 0; load(false); } }, 60000);
  }
  window.NEO = { show: show, render: render, load: load, _set: function (d) { D = d; lastLoad = Date.now(); render(); } };
})();
