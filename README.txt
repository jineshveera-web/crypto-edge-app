CRYPTO EDGE - crypto trade predictor (PWA on GitHub Pages)

WHAT IT DOES (v2)
  Pick a timeframe in Settings: 4 hours (default), 1 day, or 1 hour.
    4h: ~2 years of history. 1d: ~4 years. 1h: 180 days.
  Each scan downloads candles, FUNDING RATES and OPEN INTEREST (Bybit) for the 25 most-traded USDT coins
  (Binance spot fallback has candles only). It finds every past setup:
    Trend pullback, RSI dip in trend    (Crypto Scalper - slow strategy lab)
    Donchian breakout, Breakout retest  (Turtle Signals)
    Turtle trend ride                   (Turtle's original exit: no fixed target, exit on 10-candle low/high)
    Higher-TF trend pullback            (Turtle pullback + Scalper's higher-timeframe trend filter)
    Prime Swing                         (rebuilt from the Prime Swing Pro video: adaptive baseline + ATR band,
                                         3-condition entry, 25% take-profits at 2/4/6 ATR and on overheating,
                                         exit on opposite signal or back past entry after TP3, 4 ATR hard stop)
    Value area reversion                (volume profile video: rejection at last period's value area edge, target POC)
    Squeeze breakout                    (Bollinger squeeze, then a close outside the band with volume)
    Liquidity sweep reversal            (price runs past the 20-bar high/low and snaps back: fade it)
    Sweep + MSS + FVG                   (SMC post: in a higher-timeframe supply/demand zone, sweep of a swing high/low,
                                         structure shift, entry on the retrace into the FVG/order block, target the
                                         liquidity the move started from, at least 1.5R)
    Range fade                          (Bollinger + RSI fade, only when ADX is under 20; target the middle band)
    Pairs trade                         (ETH/BTC, SOL/AVAX, LTC/BCH, ARB/OP, ADA/DOT, UNI/AAVE: ratio 2 standard
                                         deviations from its 100-candle average -> short the rich coin, buy the cheap)
    Daily reversal (relative strength)  (each UTC day close: buy the 3 biggest 24h losers, short the 3 biggest winners)
  Regime filter (Settings, on by default): trend strategies only when ADX >= 20, range strategies only when ADX < 25.
    Liquidity pivot                     (liquidity pivot video: fast run of 2+ ATR into a level that turned price before,
                                         rejection wick, enter when a later candle closes beyond it; stop past the
                                         extreme, target where the run started)
    POC pullback (+ demand variant)     (volume profile spec: in a trend, dip to the 50-candle point of control and close
                                         back above/below it; half off at the value-area edge, rest at the 50-candle
                                         high/low, 30-candle time exit. Variant: only with a swing low/high at the POC.
                                         Profile built from candle ranges, not lower-timeframe data)
    RSI regime continuation             (Hilega Milega video: RSI(9) 21-WMA holds above/below 50 through a pullback,
                                         RSI(9) re-crosses its WMA; target just past the previous 20-bar high/low)

  Volume profile inputs: position vs last period's value area, inside/outside, distance from today's developing POC,
  room to the nearest untouched (naked) POC, value area width. Also: Bollinger squeeze (width vs recent), RSI(9) regime, and how many OTHER strategies fired on the same coin
  in the last 3 candles in the same / opposite direction (cross-check between strategies). Period = UTC day (1h), week (4h), 4 weeks (1d).

LEARNING
  Fixed watch list: the 25 most traded coins, picked once by 24h volume (Settings > Re-pick to change).
  Every scan retrains on all history incl. the newest finished calls and re-tests on unseen data.
  Strategy switch: a strategy whose last 150 picks on unseen data lose money stops being TAKE until it recovers
  (decided only from earlier test periods, so the test stays honest).
  Every live call is recorded and settled; Strategies tab = per-strategy scores; Model tab = progress over scans.
  Weighting recent data more was tested and made results worse, so all history counts equally.
  and records what really happened after fees, slippage and funding. A model learns from 32 inputs: trend on
  three timeframes, BTC trend, RSI, volatility, volume, recent moves, cost vs stop, funding (is the crowd
  already on this side?), and open-interest change (is new money backing the move?).
  Expected value uses each strategy's REAL average win and loss, so trend rides with big winners are
  valued properly even when they win less than half the time.

FILL AND COST CONTRACT (same in the backtest, live cards and recorded calls)
  A signal is only known when its candle closes. Market entry = open of the next candle. Limit entry = order at the
  signal candle's close, filled only if the next candle trades back to it; otherwise the call is MISSED (no trade).
  Recorded calls are re-anchored to that real fill. Funding is charged per settlement while a trade is held, from
  Bybit's history (0.01%/8h to either side when missing); Prime Swing pays only on the part still held and every
  partial exit is recorded. Strategy stats: 'picks' = before the strategy switch, 'taken' = after it (these add up
  to the overall number). Calls from another timeframe are settled on that timeframe's candles.

THE HONESTY GATE
  Walk-forward test: the model is trained only on setups that finished before each test period,
  then scored on 5 later periods it never saw. A live setup is marked TAKE only if ALL pass:
    >= 30 out-of-sample trades, average > +0.05R after costs, profit factor > 1.15,
    profitable in >= 3 test periods and 60% of them, and better than each strategy's plain win rate.
  If the test fails it says "No proven edge" and every signal is paper-only.
  Costs: CoinDCX USDT-M futures, Regular level 0.02% maker / 0.05% taker + 18% GST, same for every coin.
  Exits are counted as taker orders. Slippage (varies by coin) is a separate setting, default 0.05%.
  First 4h scan makes ~40 requests per coin (about a minute); later scans fetch only what is new.
  Tested on simulated markets: random markets never passed (no false edges); markets with a
  real trend effect passed with calibrated probabilities. No look-ahead (checked bar by bar).

DEPLOY
  Hosted on GitHub Pages from this repository: https://jineshveera-web.github.io/crypto-edge-app/
  Every push to main goes live within a minute or two. Open it on your phone in Chrome -> menu -> Install app.

USE
  Signals: TAKE cards show confidence (chance target hits before stop), break-even, expected value,
    entry/stop/target, quantity sized so a stop costs your "Risk per trade", margin, fees.
  Model: the test results, calibration chart, each test period, each strategy, what matters most.
  Track record: TAKE signals are paper-tracked automatically and settled on later candles.
    Trust it with money only after ~30 closed TAKE signals are positive.
  Settings: timeframe, risk Rs, Rs/USDT, leverage, CoinDCX maker/taker fee (+18% GST), market or limit entry, slippage, coins, minimum EV and confidence, strategies.
  Trend ride cards have no target: each new candle, move your stop to the trailing-exit level shown.

LIMITS
  - Prices are Bybit/Binance; CoinDCX prices differ slightly. Funding is a model input, but funding
    you would PAY while holding is not subtracted (matters most for multi-day trend rides).
  - It never places orders and needs no API keys. Scans only while the app is open.
  - A past edge can disappear. Leverage can lose money fast. Not financial advice.
