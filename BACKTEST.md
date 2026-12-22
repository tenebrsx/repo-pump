# Backtest Report — Krutons Desk (PAPER ONLY)

- **Updated:** 2026-12-22T21:39:19.802Z
- **Honest gate (LOCKED, unchanged):** `0.1%` fee/side + `10 bps` slippage/side (`~0.40%` round-trip), `65/35` chronological IS/OOS, minimum `5` trades, non-INIT check, clean 12-coin spot crypto holdout (**all 7 checks positive + PF > 1**).
- **Primary universe (12 coins):** BTCUSDT, ETHUSDT, SOLUSDT, PNUTUSDT, MIRAUSDT, BMTUSDT, HOMEUSDT, BANKUSDT, INITUSDT, LAYERUSDT, GTCUSDT, MEMEUSDT
- **Clean spot crypto holdout (12 coins, zero stock/index tickers):** ZKCUSDT, STOUSDT, KATUSDT, ZECUSDT, RESOLVUSDT, GALAUSDT, WLDUSDT, EULUSDT, SUIUSDT, NEARUSDT, DOGEUSDT, AVAXUSDT
- **Risk limits (unchanged):** 2% max risk/trade, 5 max concurrent, 25% max allocation/coin, 5% daily loss pause, 15% peak drawdown kill-switch.

## Current enabled scoreboard

1. **`squeeze_1d_bb30_atr25`** *(baseline — untouched)*: Primary `88t | +52.76% | Exp +3.157% (IS +0.807% / OOS +9.796%) | PF 1.79` | Non-INIT `+3.289%` | Holdout `91t | Exp +5.014% (IS +3.699% / OOS +10.735%) | PF 2.21`.
2. **`scan_squeeze_vol_1d_125`** *(3. Volume scanner)*: ENABLED: Passed Primary (agg +1.256%, IS +1.633%, OOS +0.190%), non-INIT (+1.636%), AND clean 12-coin holdout (agg +5.859%, IS +4.375%, OOS +12.881%).
2. **`scan_squeeze_vol_1d_150`** *(3. Volume scanner)*: ENABLED: Passed Primary (agg +1.181%, IS +1.541%, OOS +0.253%), non-INIT (+1.749%), AND clean 12-coin holdout (agg +5.954%, IS +3.955%, OOS +14.518%).
2. **`squeeze_1d_funding_filter_02`** *(6. Funding / OI)*: ENABLED: Passed Primary (agg +3.135%, IS +1.004%, OOS +8.930%), non-INIT (+3.224%), AND clean 12-coin holdout (agg +4.399%, IS +3.403%, OOS +8.381%).
2. **`squeeze_1d_funding_filter_01`** *(6. Funding / OI)*: ENABLED: Passed Primary (agg +3.135%, IS +1.004%, OOS +8.930%), non-INIT (+3.224%), AND clean 12-coin holdout (agg +4.399%, IS +3.403%, OOS +8.381%).

## Round 2 — Per-family verdicts (26 genuinely new variants)

- **1. Mean reversion**: No full pass (1 near-passer / rejected)
- **2. Momentum breakout**: No full pass (2 near-passer / rejected)
- **3. Volume scanner**: **PASSED (`scan_squeeze_vol_1d_125`, `scan_squeeze_vol_1d_150`)**
- **4. Donchian trend**: No full pass (5 near-passer / rejected)
- **5. RS rotation**: No full pass (4 near-passer / rejected)
- **6. Funding / OI**: **PASSED (`squeeze_1d_funding_filter_02`, `squeeze_1d_funding_filter_01`)**

## Round 2 — Complete results table (Primary 12 vs Clean Holdout 12)

| Family | Variant | TF | Avg Win | Prim T | Prim WR | Prim Ret | Prim Exp | Prim IS | Prim OOS | Prim PF | Non-INIT | Hold T | Hold Exp | Hold IS | Hold OOS | Hold PF | Verdict |
| --- | --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1. Mean reversion | 4h Hurst<0.5 + ADX<22 + z<=-2.5 (exit BB mid) | 4h | +3.78% | 39 | 46.2% | -10.25% | -1.094% | +0.384% | -2.818% | 0.59 | -1.373% (36t) | 31 | -1.106% | -1.741% | +0.722% | 0.64 | **DISABLED** |
| 1. Mean reversion | 4h deep z<=-3.0 + ADX<22 (exit BB mid) | 4h | +4.97% | 75 | 34.7% | -30.72% | -1.599% | -1.121% | -2.209% | 0.49 | -1.599% (75t) | 65 | -1.026% | -1.941% | +0.439% | 0.67 | **DISABLED** |
| 1. Mean reversion | 1d Hurst<0.5 + z<=-2.2 below BB lower (exit BB mid) | 1d | +16.40% | 27 | 59.3% | +1.86% | +1.410% | +2.724% | -4.369% | 1.08 | -1.309% (22t) | 24 | +4.945% | +7.887% | +0.826% | 1.73 | **NEAR/REJ** |
| 1. Mean reversion | 1d deep z<=-2.5 + ADX<22 (exit BB mid) | 1d | +10.60% | 33 | 39.4% | -18.14% | -6.535% | -8.969% | -2.277% | 0.51 | -5.807% (31t) | 27 | -4.765% | -6.923% | -0.448% | 0.39 | **DISABLED** |
| 2. Momentum breakout | 4h Breakout -> pullback retest hold (within 6 bars) | 4h | +11.25% | 308 | 28.6% | -15.18% | -0.531% | +0.660% | -2.768% | 0.93 | -0.354% (273t) | 252 | +0.124% | +0.470% | -0.544% | 1.08 | **DISABLED** |
| 2. Momentum breakout | MTF: 4h uptrend (close>EMA50>EMA200) + 1h 20-bar breakout | 1h | +7.28% | 24 | 33.3% | -5.20% | -1.575% | -1.300% | -1.900% | 0.70 | -5.317% (9t) | 4 | -2.631% | -2.631% | +0.000% | 0.00 | **DISABLED** |
| 2. Momentum breakout | 1d Long consolidation (30d range<=40%) breakout | 1d | +24.77% | 44 | 29.5% | -5.16% | -1.141% | -1.238% | -1.001% | 0.88 | -1.428% (41t) | 29 | +11.002% | +4.324% | +18.157% | 3.38 | **NEAR/REJ** |
| 2. Momentum breakout | 4h Long consolidation (20d/120-bar range<=35%) breakout | 4h | +13.99% | 64 | 26.6% | -2.09% | -0.112% | +1.307% | -3.473% | 0.95 | +0.187% (60t) | 52 | +1.787% | +1.569% | +2.982% | 1.56 | **NEAR/REJ** |
| 3. Volume scanner | 1d Pre-breakout squeeze (BB<=35th) + rel vol>=1.25x | 1d | +23.00% | 88 | 31.8% | +11.75% | +1.256% | +1.633% | +0.190% | 1.17 | +1.636% (80t) | 86 | +5.859% | +4.375% | +12.881% | 2.41 | **ENABLED** |
| 3. Volume scanner | 1d Squeeze_1d (BB<=30th) + rel vol>=1.5x combo | 1d | +22.99% | 68 | 30.9% | +9.65% | +1.181% | +1.541% | +0.253% | 1.16 | +1.749% (62t) | 74 | +5.954% | +3.955% | +14.518% | 2.62 | **ENABLED** |
| 3. Volume scanner | 4h Pre-breakout squeeze (BB<=30th) + rel vol>=1.35x | 4h | +10.48% | 306 | 25.5% | -38.37% | -0.658% | -0.063% | -1.940% | 0.81 | -0.919% (272t) | 284 | +0.539% | +0.921% | -0.490% | 1.13 | **DISABLED** |
| 4. Donchian trend | 1d 100d Donchian / 20d exit + 3.0x ATR, BTC>200d MA | 1d | +54.10% | 19 | 21.1% | -1.44% | -2.530% | -5.508% | +0.150% | 0.93 | -7.937% (17t) | 14 | +26.058% | +37.810% | +10.389% | 4.25 | **NEAR/REJ** |
| 4. Donchian trend | 1d 55d Donchian BTC>200d — ATR-trail (3.0x) exit ONLY | 1d | +45.98% | 25 | 32.0% | +11.77% | +1.517% | -2.804% | +4.397% | 1.61 | -4.142% (23t) | 21 | +18.750% | +28.511% | +9.876% | 3.43 | **NEAR/REJ** |
| 4. Donchian trend | 1d 55d Donchian BTC>200d — 20d channel exit ONLY | 1d | +102.21% | 19 | 21.1% | -6.33% | -4.949% | -6.972% | -3.479% | 0.74 | -8.450% (18t) | 18 | +34.622% | +69.018% | +7.105% | 4.60 | **NEAR/REJ** |
| 4. Donchian trend | 1d Donchian(20/10) ONLY from BB-compression (<=30th pct) | 1d | +20.89% | 67 | 34.3% | +12.69% | +1.415% | +1.995% | -0.162% | 1.21 | +1.144% (62t) | 74 | +3.539% | +3.745% | +2.575% | 1.91 | **NEAR/REJ** |
| 4. Donchian trend | 4h 120-bar (20d) Donchian / 40-bar exit, BTC>200d MA | 4h | +14.20% | 45 | 20.0% | -20.49% | -2.451% | +5.496% | -3.673% | 0.48 | -1.215% (32t) | 34 | +2.990% | +5.518% | +1.936% | 2.13 | **NEAR/REJ** |
| 5. RS rotation | 1d Weekly rebal, Top 2, 30d mom/ATR, $2M liq, BTC>EMA50 | 1d | +16.58% | 39 | 46.2% | -30.05% | -3.082% | -4.331% | -0.583% | 0.60 | -2.633% (37t) | 36 | +4.588% | +0.516% | +13.842% | 1.83 | **NEAR/REJ** |
| 5. RS rotation | 1d Weekly rebal, Top 2, 45d mom/ATR, $2M liq, BTC>EMA50 | 1d | +24.38% | 31 | 35.5% | -30.83% | -3.979% | -6.685% | +1.704% | 0.62 | -3.468% (29t) | 38 | +5.040% | -1.389% | +29.150% | 1.89 | **DISABLED** |
| 5. RS rotation | 1d Weekly rebal, Top 2, 60d mom/ATR, $2M liq, BTC>EMA50 | 1d | +24.38% | 25 | 36.0% | -34.76% | -5.562% | -6.026% | -4.575% | 0.54 | -5.431% (24t) | 37 | +4.625% | +0.931% | +13.355% | 1.76 | **NEAR/REJ** |
| 5. RS rotation | 1d Weekly rebal, Top 2, 30d mom/ATR, $2M liq, BTC>200d | 1d | +105.41% | 19 | 42.1% | -28.73% | -6.048% | -4.864% | -6.471% | 0.20 | -5.241% (18t) | 13 | +95.521% | +288.484% | +9.760% | 13.50 | **NEAR/REJ** |
| 5. RS rotation | 1d Biweekly rebal, Top 2, 45d mom/ATR, $2M liq, BTC>EMA50 | 1d | +41.57% | 24 | 37.5% | -27.06% | -4.510% | -9.377% | +5.225% | 0.65 | -7.026% (23t) | 22 | +18.366% | +14.026% | +33.123% | 3.24 | **NEAR/REJ** |
| 6. Funding / OI | 1d Contrarian SHORT fading extreme +funding (>=0.03%) below EMA20 | 1d | +42.13% | 1 | 100.0% | +4.19% | +42.127% | +0.000% | +42.127% | 99.00 | +42.127% (1t) | 1 | -10.834% | +0.000% | -10.834% | 0.00 | **DISABLED** |
| 6. Funding / OI | 4h OI divergence LONG: price up + OI down >=3% (short covering) | 4h | +7.05% | 76 | 26.3% | +9.35% | +0.443% | +0.000% | +0.443% | 1.30 | -1.248% (67t) | 68 | -1.883% | +0.000% | -1.883% | 0.23 | **DISABLED** |
| 6. Funding / OI | 4h OI divergence SHORT: price down + OI up >=3% (new shorts) | 4h | +5.85% | 61 | 27.9% | -12.98% | -1.272% | +0.000% | -1.272% | 0.60 | -1.083% (56t) | 66 | -2.110% | +0.000% | -2.110% | 0.37 | **DISABLED** |
| 6. Funding / OI | squeeze_1d + funding filter (skip FR > +0.02%/8h) | 1d | +23.97% | 93 | 34.4% | +54.19% | +3.135% | +1.004% | +8.930% | 1.78 | +3.224% (85t) | 95 | +4.399% | +3.403% | +8.381% | 2.05 | **ENABLED** |
| 6. Funding / OI | squeeze_1d + tight funding filter (skip FR > +0.01%/8h) | 1d | +23.97% | 93 | 34.4% | +54.19% | +3.135% | +1.004% | +8.930% | 1.78 | +3.224% (85t) | 95 | +4.399% | +3.403% | +8.381% | 2.05 | **ENABLED** |

## Walk-forward validation (3 chronological folds — all passers & near-passers)

| Variant | Status | Fold 1 (early) | Fold 2 (mid) | Fold 3 (recent) | Verdict |
| --- | --- | --- | --- | --- | --- |
| `scan_squeeze_vol_1d_125` | ENABLED | 50t +2.85% (PF 1.66) | 79t -0.21% (PF 0.88) | 45t +10.85% (PF 4.05) | ENABLED: Passed Primary (agg +1.256%, IS +1.633%, OOS +0.190%), non-INIT (+1.636%), AND clean 12-coin holdout (agg +5.859%, IS +4.375%, OOS +12.881%). |
| `scan_squeeze_vol_1d_150` | ENABLED | 40t +0.33% (PF 1.21) | 57t +0.57% (PF 1.01) | 45t +10.56% (PF 4.05) | ENABLED: Passed Primary (agg +1.181%, IS +1.541%, OOS +0.253%), non-INIT (+1.749%), AND clean 12-coin holdout (agg +5.954%, IS +3.955%, OOS +14.518%). |
| `squeeze_1d_funding_filter_02` | ENABLED | 55t +1.78% (PF 1.42) | 72t -0.78% (PF 0.85) | 61t +10.95% (PF 4.04) | ENABLED: Passed Primary (agg +3.135%, IS +1.004%, OOS +8.930%), non-INIT (+3.224%), AND clean 12-coin holdout (agg +4.399%, IS +3.403%, OOS +8.381%). |
| `squeeze_1d_funding_filter_01` | ENABLED | 55t +1.78% (PF 1.42) | 72t -0.78% (PF 0.85) | 61t +10.95% (PF 4.04) | ENABLED: Passed Primary (agg +3.135%, IS +1.004%, OOS +8.930%), non-INIT (+3.224%), AND clean 12-coin holdout (agg +4.399%, IS +3.403%, OOS +8.381%). |
| `mr_1d_hurst_z22_bb` | NEAR/REJ | 11t +11.47% (PF 5.06) | 23t +3.44% (PF 1.19) | 17t -2.86% (PF 0.75) | NEAR-PASSER (holdout passed, primary failed): Holdout +4.945% (PF 1.73), Primary agg 1.410% (IS 2.724%, OOS -4.369%). |
| `mom_long_consol_1d_30` | NEAR/REJ | 19t +1.46% (PF 1.57) | 16t -9.55% (PF 0.00) | 38t +10.36% (PF 3.49) | NEAR-PASSER (holdout passed, primary failed): Holdout +11.002% (PF 3.38), Primary agg -1.141% (IS -1.238%, OOS -1.001%). |
| `mom_long_consol_4h_120` | NEAR/REJ | 39t -0.25% (PF 0.87) | 29t -0.34% (PF 0.90) | 48t +2.19% (PF 1.81) | NEAR-PASSER (holdout passed, primary failed): Holdout +1.787% (PF 1.56), Primary agg -0.112% (IS 1.307%, OOS -3.473%). |
| `don_1d_100_20_btc200` | NEAR/REJ | 17t +14.88% (PF 2.10) | 0t +0.00% (PF 0.00) | 16t +3.99% (PF 1.99) | NEAR-PASSER (holdout passed, primary failed): Holdout +26.058% (PF 4.25), Primary agg -2.530% (IS -5.508%, OOS 0.150%). |
| `don_1d_55_btc200_atr_only` | NEAR/REJ | 19t +14.30% (PF 2.35) | 0t +0.00% (PF 0.00) | 27t +5.93% (PF 2.39) | NEAR-PASSER (holdout passed, primary failed): Holdout +18.750% (PF 3.43), Primary agg 1.517% (IS -2.804%, OOS 4.397%). |
| `don_1d_55_btc200_chan_only` | NEAR/REJ | 15t +34.06% (PF 4.25) | 0t +0.00% (PF 0.00) | 22t +0.83% (PF 1.31) | NEAR-PASSER (holdout passed, primary failed): Holdout +34.622% (PF 4.60), Primary agg -4.949% (IS -6.972%, OOS -3.479%). |
| `don_1d_20_10_squeeze_only` | NEAR/REJ | 47t +2.79% (PF 1.74) | 39t -2.96% (PF 0.46) | 55t +6.21% (PF 2.39) | NEAR-PASSER (holdout passed, primary failed): Holdout +3.539% (PF 1.91), Primary agg 1.415% (IS 1.995%, OOS -0.162%). |
| `don_4h_120_40_btc200` | NEAR/REJ | 28t +4.15% (PF 2.89) | 43t -2.11% (PF 0.63) | 8t -4.25% (PF 0.34) | NEAR-PASSER (holdout passed, primary failed): Holdout +2.990% (PF 2.13), Primary agg -2.451% (IS 5.496%, OOS -3.673%). |
| `rs_w_top2_30d_atr_btc50` | NEAR/REJ | 36t -1.84% (PF 0.75) | 7t -4.92% (PF 0.28) | 32t +4.56% (PF 1.77) | NEAR-PASSER (holdout passed, primary failed): Holdout +4.588% (PF 1.83), Primary agg -3.082% (IS -4.331%, OOS -0.583%). |
| `rs_w_top2_60d_atr_btc50` | NEAR/REJ | 30t -2.63% (PF 0.70) | 7t -5.99% (PF 0.40) | 25t +6.11% (PF 1.78) | NEAR-PASSER (holdout passed, primary failed): Holdout +4.625% (PF 1.76), Primary agg -5.562% (IS -6.026%, OOS -4.575%). |
| `rs_w_top2_30d_atr_btc200` | NEAR/REJ | 9t +125.51% (PF 33.57) | 0t +0.00% (PF 0.00) | 23t -0.12% (PF 0.99) | NEAR-PASSER (holdout passed, primary failed): Holdout +95.521% (PF 13.50), Primary agg -6.048% (IS -4.864%, OOS -6.471%). |
| `rs_2w_top2_45d_atr_btc50` | NEAR/REJ | 22t +5.64% (PF 1.45) | 6t -8.10% (PF 0.12) | 18t +12.24% (PF 2.38) | NEAR-PASSER (holdout passed, primary failed): Holdout +18.366% (PF 3.24), Primary agg -4.510% (IS -9.377%, OOS 5.225%). |

## Per-coin tables — Round 2 passers & near-passers

### `scan_squeeze_vol_1d_125` — 1d Pre-breakout squeeze (BB<=35th) + rel vol>=1.25x
- **Verdict:** ENABLED: Passed Primary (agg +1.256%, IS +1.633%, OOS +0.190%), non-INIT (+1.636%), AND clean 12-coin holdout (agg +5.859%, IS +4.375%, OOS +12.881%).

| Set | Coin | Bars | Trades | WR | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Primary | BTCUSDT | 730 | 7 | 14.3% | -1.77% | -1.152% | -3.427% | +12.501% | 0.64 | 4.90% |
| Primary | ETHUSDT | 730 | 11 | 36.4% | +0.48% | -0.430% | -1.390% | +3.890% | 1.05 | 7.29% |
| Primary | SOLUSDT | 730 | 11 | 45.5% | -1.18% | -0.884% | -2.155% | +2.507% | 0.82 | 5.41% |
| Primary | PNUTUSDT | 730 | 11 | 27.3% | +7.05% | +4.036% | +5.788% | -3.847% | 1.73 | 3.81% |
| Primary | MIRAUSDT | 453 | 4 | 50.0% | +0.32% | +1.098% | +2.174% | +0.022% | 1.19 | 0.91% |
| Primary | BMTUSDT | 645 | 7 | 28.6% | -5.27% | -5.229% | -6.474% | -3.570% | 0.15 | 5.96% |
| Primary | HOMEUSDT | 559 | 3 | 0.0% | -3.29% | -6.109% | -5.198% | -7.931% | 0.00 | 3.29% |
| Primary | BANKUSDT | 405 | 6 | 33.3% | +8.00% | +14.834% | +20.800% | -14.995% | 2.36 | 3.83% |
| Primary | INITUSDT | 608 | 8 | 25.0% | -4.83% | -2.542% | -11.865% | +12.997% | 0.44 | 8.65% |
| Primary | LAYERUSDT | 680 | 6 | 16.7% | +9.64% | +8.293% | +11.248% | -6.484% | 2.91 | 3.42% |
| Primary | GTCUSDT | 730 | 7 | 57.1% | +3.40% | +4.724% | +9.703% | -1.915% | 1.72 | 2.02% |
| Primary | MEMEUSDT | 730 | 7 | 28.6% | -0.80% | -1.756% | -0.564% | -8.908% | 0.83 | 2.67% |
| Holdout | ZKCUSDT | 464 | 5 | 20.0% | -3.67% | -3.188% | -3.910% | -0.302% | 0.19 | 4.47% |
| Holdout | STOUSDT | 600 | 7 | 14.3% | -5.58% | -5.005% | -4.726% | -6.682% | 0.32 | 6.91% |
| Holdout | KATUSDT | 280 | 3 | 0.0% | -4.51% | -8.259% | -8.259% | +0.000% | 0.00 | 4.51% |
| Holdout | ZECUSDT | 730 | 9 | 55.6% | +37.18% | +23.741% | +15.910% | +86.387% | 8.97 | 2.21% |
| Holdout | RESOLVUSDT | 560 | 7 | 42.9% | -0.30% | +2.593% | +3.588% | -3.378% | 0.93 | 2.62% |
| Holdout | GALAUSDT | 730 | 6 | 50.0% | -3.51% | -3.335% | -1.123% | -14.394% | 0.25 | 3.83% |
| Holdout | WLDUSDT | 730 | 8 | 62.5% | +5.56% | +4.586% | +7.421% | -0.140% | 2.50 | 2.07% |
| Holdout | EULUSDT | 436 | 3 | 66.7% | +23.37% | +45.519% | +71.746% | -6.933% | 19.10 | 1.04% |
| Holdout | SUIUSDT | 730 | 9 | 55.6% | +9.68% | +4.648% | +2.954% | +18.196% | 2.46 | 3.24% |
| Holdout | NEARUSDT | 730 | 12 | 25.0% | +24.81% | +10.181% | +2.116% | +34.375% | 3.71 | 7.11% |
| Holdout | DOGEUSDT | 730 | 9 | 55.6% | +9.88% | +5.019% | +3.879% | +14.139% | 2.96 | 3.75% |
| Holdout | AVAXUSDT | 730 | 8 | 37.5% | -2.42% | -1.825% | -2.582% | +3.475% | 0.67 | 4.26% |

### `scan_squeeze_vol_1d_150` — 1d Squeeze_1d (BB<=30th) + rel vol>=1.5x combo
- **Verdict:** ENABLED: Passed Primary (agg +1.181%, IS +1.541%, OOS +0.253%), non-INIT (+1.749%), AND clean 12-coin holdout (agg +5.954%, IS +3.955%, OOS +14.518%).

| Set | Coin | Bars | Trades | WR | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Primary | BTCUSDT | 730 | 6 | 16.7% | -1.94% | -1.455% | -4.247% | +12.501% | 0.62 | 5.07% |
| Primary | ETHUSDT | 730 | 10 | 30.0% | +0.36% | -0.580% | -1.697% | +3.890% | 1.04 | 6.87% |
| Primary | SOLUSDT | 730 | 6 | 50.0% | -0.39% | -1.169% | -4.583% | +5.659% | 0.89 | 3.61% |
| Primary | PNUTUSDT | 730 | 9 | 22.2% | +0.41% | -0.590% | +0.340% | -3.847% | 1.05 | 5.22% |
| Primary | MIRAUSDT | 453 | 2 | 100.0% | +1.99% | +8.771% | +11.110% | +6.432% | 99.00 | 0.00% |
| Primary | BMTUSDT | 645 | 6 | 16.7% | -5.40% | -6.210% | -8.850% | -3.570% | 0.13 | 6.09% |
| Primary | HOMEUSDT | 559 | 1 | 0.0% | -1.53% | -7.931% | +0.000% | -7.931% | 0.00 | 1.53% |
| Primary | BANKUSDT | 405 | 5 | 40.0% | +8.52% | +18.397% | +26.745% | -14.995% | 2.60 | 3.31% |
| Primary | INITUSDT | 608 | 6 | 16.7% | -4.57% | -4.688% | -12.115% | +10.167% | 0.37 | 7.26% |
| Primary | LAYERUSDT | 680 | 5 | 20.0% | +10.00% | +11.070% | +15.459% | -6.484% | 3.14 | 3.06% |
| Primary | GTCUSDT | 730 | 6 | 50.0% | +2.65% | +4.698% | +11.311% | -1.915% | 1.56 | 2.03% |
| Primary | MEMEUSDT | 730 | 6 | 33.3% | -0.43% | -2.100% | -2.100% | +0.000% | 0.90 | 3.82% |
| Holdout | ZKCUSDT | 464 | 3 | 33.3% | -1.28% | -0.729% | -0.942% | -0.302% | 0.40 | 2.11% |
| Holdout | STOUSDT | 600 | 7 | 14.3% | -5.58% | -5.005% | -4.726% | -6.682% | 0.32 | 6.91% |
| Holdout | KATUSDT | 280 | 3 | 0.0% | -4.51% | -8.259% | -8.259% | +0.000% | 0.00 | 4.51% |
| Holdout | ZECUSDT | 730 | 8 | 62.5% | +29.08% | +19.133% | +9.525% | +86.387% | 8.95 | 1.80% |
| Holdout | RESOLVUSDT | 560 | 6 | 33.3% | -1.04% | +1.524% | +2.953% | -5.620% | 0.78 | 2.96% |
| Holdout | GALAUSDT | 730 | 5 | 60.0% | -1.80% | -2.500% | +0.473% | -14.394% | 0.40 | 2.33% |
| Holdout | WLDUSDT | 730 | 6 | 66.7% | +3.50% | +4.250% | +3.411% | +5.928% | 2.80 | 1.87% |
| Holdout | EULUSDT | 436 | 3 | 66.7% | +23.37% | +45.519% | +71.746% | -6.933% | 19.10 | 1.04% |
| Holdout | SUIUSDT | 730 | 7 | 71.4% | +11.49% | +6.488% | +4.537% | +18.196% | 4.48 | 2.05% |
| Holdout | NEARUSDT | 730 | 12 | 25.0% | +23.89% | +9.756% | +1.549% | +34.375% | 3.38 | 8.03% |
| Holdout | DOGEUSDT | 730 | 8 | 50.0% | +7.78% | +4.622% | +3.262% | +14.139% | 2.69 | 4.24% |
| Holdout | AVAXUSDT | 730 | 6 | 50.0% | -0.81% | -1.444% | -2.428% | +3.475% | 0.82 | 2.05% |

### `squeeze_1d_funding_filter_02` — squeeze_1d + funding filter (skip FR > +0.02%/8h)
- **Verdict:** ENABLED: Passed Primary (agg +3.135%, IS +1.004%, OOS +8.930%), non-INIT (+3.224%), AND clean 12-coin holdout (agg +4.399%, IS +3.403%, OOS +8.381%).

| Set | Coin | Bars | Trades | WR | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Primary | BTCUSDT | 730 | 9 | 11.1% | -3.24% | -1.547% | -3.200% | +4.241% | 0.49 | 6.36% |
| Primary | ETHUSDT | 730 | 13 | 38.5% | +2.33% | +0.319% | -0.331% | +3.890% | 1.26 | 6.43% |
| Primary | SOLUSDT | 730 | 11 | 54.5% | +1.82% | +0.379% | -0.419% | +2.507% | 1.37 | 3.86% |
| Primary | PNUTUSDT | 730 | 9 | 33.3% | +5.85% | +2.662% | +2.480% | +3.298% | 1.74 | 5.22% |
| Primary | MIRAUSDT | 453 | 4 | 50.0% | -0.99% | +0.265% | +2.174% | -1.644% | 0.67 | 2.95% |
| Primary | BMTUSDT | 645 | 9 | 33.3% | +29.66% | +15.883% | -5.892% | +59.433% | 5.94 | 5.89% |
| Primary | HOMEUSDT | 559 | 3 | 0.0% | -3.67% | -9.706% | -5.614% | -11.752% | 0.00 | 3.67% |
| Primary | BANKUSDT | 405 | 5 | 40.0% | +8.52% | +18.397% | +26.745% | -14.995% | 2.60 | 3.31% |
| Primary | INITUSDT | 608 | 8 | 25.0% | +3.09% | +2.187% | -10.516% | +23.359% | 1.41 | 7.60% |
| Primary | LAYERUSDT | 680 | 5 | 40.0% | +13.10% | +13.700% | +16.010% | +4.461% | 5.86 | 2.70% |
| Primary | GTCUSDT | 730 | 10 | 40.0% | -3.05% | -1.884% | -0.112% | -4.542% | 0.67 | 5.15% |
| Primary | MEMEUSDT | 730 | 7 | 28.6% | +0.78% | -0.117% | -0.117% | +0.000% | 1.19 | 2.67% |
| Holdout | ZKCUSDT | 464 | 5 | 20.0% | -3.43% | -2.980% | -3.649% | -0.302% | 0.20 | 4.24% |
| Holdout | STOUSDT | 600 | 8 | 12.5% | -7.37% | -5.540% | -4.726% | -7.984% | 0.27 | 7.37% |
| Holdout | KATUSDT | 280 | 3 | 0.0% | -4.51% | -8.259% | -8.259% | +0.000% | 0.00 | 4.51% |
| Holdout | ZECUSDT | 730 | 11 | 45.5% | +36.73% | +18.955% | +14.209% | +40.316% | 6.51 | 2.76% |
| Holdout | RESOLVUSDT | 560 | 6 | 33.3% | -0.71% | +1.898% | +2.953% | -3.378% | 0.84 | 2.63% |
| Holdout | GALAUSDT | 730 | 8 | 50.0% | -2.60% | -1.893% | -0.107% | -14.394% | 0.55 | 3.79% |
| Holdout | WLDUSDT | 730 | 7 | 57.1% | +1.62% | +2.087% | +3.411% | +0.322% | 1.42 | 2.39% |
| Holdout | EULUSDT | 436 | 4 | 50.0% | +22.05% | +30.558% | +43.055% | -6.933% | 9.43 | 1.32% |
| Holdout | SUIUSDT | 730 | 9 | 55.6% | +10.21% | +4.884% | +3.220% | +18.196% | 2.68 | 3.22% |
| Holdout | NEARUSDT | 730 | 14 | 28.6% | +23.32% | +7.681% | +2.193% | +21.403% | 3.07 | 7.27% |
| Holdout | DOGEUSDT | 730 | 9 | 55.6% | +9.88% | +5.019% | +3.879% | +14.139% | 2.96 | 3.75% |
| Holdout | AVAXUSDT | 730 | 11 | 27.3% | -6.03% | -3.306% | -4.115% | +0.332% | 0.45 | 6.36% |

### `squeeze_1d_funding_filter_01` — squeeze_1d + tight funding filter (skip FR > +0.01%/8h)
- **Verdict:** ENABLED: Passed Primary (agg +3.135%, IS +1.004%, OOS +8.930%), non-INIT (+3.224%), AND clean 12-coin holdout (agg +4.399%, IS +3.403%, OOS +8.381%).

| Set | Coin | Bars | Trades | WR | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Primary | BTCUSDT | 730 | 9 | 11.1% | -3.24% | -1.547% | -3.200% | +4.241% | 0.49 | 6.36% |
| Primary | ETHUSDT | 730 | 13 | 38.5% | +2.33% | +0.319% | -0.331% | +3.890% | 1.26 | 6.43% |
| Primary | SOLUSDT | 730 | 11 | 54.5% | +1.82% | +0.379% | -0.419% | +2.507% | 1.37 | 3.86% |
| Primary | PNUTUSDT | 730 | 9 | 33.3% | +5.85% | +2.662% | +2.480% | +3.298% | 1.74 | 5.22% |
| Primary | MIRAUSDT | 453 | 4 | 50.0% | -0.99% | +0.265% | +2.174% | -1.644% | 0.67 | 2.95% |
| Primary | BMTUSDT | 645 | 9 | 33.3% | +29.66% | +15.883% | -5.892% | +59.433% | 5.94 | 5.89% |
| Primary | HOMEUSDT | 559 | 3 | 0.0% | -3.67% | -9.706% | -5.614% | -11.752% | 0.00 | 3.67% |
| Primary | BANKUSDT | 405 | 5 | 40.0% | +8.52% | +18.397% | +26.745% | -14.995% | 2.60 | 3.31% |
| Primary | INITUSDT | 608 | 8 | 25.0% | +3.09% | +2.187% | -10.516% | +23.359% | 1.41 | 7.60% |
| Primary | LAYERUSDT | 680 | 5 | 40.0% | +13.10% | +13.700% | +16.010% | +4.461% | 5.86 | 2.70% |
| Primary | GTCUSDT | 730 | 10 | 40.0% | -3.05% | -1.884% | -0.112% | -4.542% | 0.67 | 5.15% |
| Primary | MEMEUSDT | 730 | 7 | 28.6% | +0.78% | -0.117% | -0.117% | +0.000% | 1.19 | 2.67% |
| Holdout | ZKCUSDT | 464 | 5 | 20.0% | -3.43% | -2.980% | -3.649% | -0.302% | 0.20 | 4.24% |
| Holdout | STOUSDT | 600 | 8 | 12.5% | -7.37% | -5.540% | -4.726% | -7.984% | 0.27 | 7.37% |
| Holdout | KATUSDT | 280 | 3 | 0.0% | -4.51% | -8.259% | -8.259% | +0.000% | 0.00 | 4.51% |
| Holdout | ZECUSDT | 730 | 11 | 45.5% | +36.73% | +18.955% | +14.209% | +40.316% | 6.51 | 2.76% |
| Holdout | RESOLVUSDT | 560 | 6 | 33.3% | -0.71% | +1.898% | +2.953% | -3.378% | 0.84 | 2.63% |
| Holdout | GALAUSDT | 730 | 8 | 50.0% | -2.60% | -1.893% | -0.107% | -14.394% | 0.55 | 3.79% |
| Holdout | WLDUSDT | 730 | 7 | 57.1% | +1.62% | +2.087% | +3.411% | +0.322% | 1.42 | 2.39% |
| Holdout | EULUSDT | 436 | 4 | 50.0% | +22.05% | +30.558% | +43.055% | -6.933% | 9.43 | 1.32% |
| Holdout | SUIUSDT | 730 | 9 | 55.6% | +10.21% | +4.884% | +3.220% | +18.196% | 2.68 | 3.22% |
| Holdout | NEARUSDT | 730 | 14 | 28.6% | +23.32% | +7.681% | +2.193% | +21.403% | 3.07 | 7.27% |
| Holdout | DOGEUSDT | 730 | 9 | 55.6% | +9.88% | +5.019% | +3.879% | +14.139% | 2.96 | 3.75% |
| Holdout | AVAXUSDT | 730 | 11 | 27.3% | -6.03% | -3.306% | -4.115% | +0.332% | 0.45 | 6.36% |

### `mr_1d_hurst_z22_bb` — 1d Hurst<0.5 + z<=-2.2 below BB lower (exit BB mid)
- **Verdict:** NEAR-PASSER (holdout passed, primary failed): Holdout +4.945% (PF 1.73), Primary agg 1.410% (IS 2.724%, OOS -4.369%).

| Set | Coin | Bars | Trades | WR | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Primary | BTCUSDT | 730 | 1 | 0.0% | -2.06% | -9.482% | -9.482% | +0.000% | 0.00 | 2.06% |
| Primary | ETHUSDT | 730 | 1 | 100.0% | +1.65% | +12.646% | +12.646% | +0.000% | 99.00 | 0.00% |
| Primary | SOLUSDT | 730 | 3 | 66.7% | -0.36% | -0.963% | -0.963% | +0.000% | 0.82 | 2.02% |
| Primary | PNUTUSDT | 730 | 2 | 100.0% | +0.63% | +4.443% | +6.742% | +2.145% | 99.00 | 0.00% |
| Primary | MIRAUSDT | 453 | 2 | 50.0% | -1.70% | -6.708% | -15.913% | +2.497% | 0.17 | 2.03% |
| Primary | BMTUSDT | 645 | 2 | 50.0% | -0.55% | -7.111% | -7.111% | +0.000% | 0.73 | 2.01% |
| Primary | HOMEUSDT | 559 | 1 | 100.0% | +1.14% | +6.941% | +6.941% | +0.000% | 99.00 | 0.00% |
| Primary | BANKUSDT | 405 | 1 | 0.0% | -2.03% | -19.136% | -19.136% | +0.000% | 0.00 | 2.03% |
| Primary | INITUSDT | 608 | 5 | 80.0% | +5.28% | +13.373% | +15.740% | +3.901% | 3.63 | 1.98% |
| Primary | LAYERUSDT | 680 | 5 | 40.0% | +0.44% | +0.690% | +0.690% | +0.000% | 1.07 | 3.89% |
| Primary | MEMEUSDT | 730 | 4 | 50.0% | -0.59% | -0.392% | +14.410% | -15.193% | 0.85 | 3.93% |
| Holdout | ZKCUSDT | 464 | 2 | 50.0% | -1.20% | -3.347% | +0.000% | -3.347% | 0.41 | 2.03% |
| Holdout | STOUSDT | 600 | 3 | 100.0% | +3.23% | +7.385% | +7.166% | +7.494% | 99.00 | 0.00% |
| Holdout | ZECUSDT | 730 | 1 | 0.0% | -2.02% | -24.207% | +0.000% | -24.207% | 0.00 | 2.02% |
| Holdout | RESOLVUSDT | 560 | 2 | 100.0% | +3.20% | +17.578% | +26.649% | +8.507% | 99.00 | 0.00% |
| Holdout | GALAUSDT | 730 | 3 | 100.0% | +9.88% | +24.665% | +10.175% | +53.646% | 99.00 | 0.00% |
| Holdout | WLDUSDT | 730 | 3 | 100.0% | +4.54% | +13.532% | +13.532% | +0.000% | 99.00 | 0.00% |
| Holdout | SUIUSDT | 730 | 1 | 0.0% | -2.03% | -18.346% | -18.346% | +0.000% | 0.00 | 2.03% |
| Holdout | NEARUSDT | 730 | 1 | 100.0% | +5.50% | +44.236% | +44.236% | +0.000% | 99.00 | 0.00% |
| Holdout | DOGEUSDT | 730 | 4 | 25.0% | -3.80% | -4.850% | +0.455% | -10.156% | 0.38 | 6.00% |
| Holdout | AVAXUSDT | 730 | 4 | 25.0% | -3.99% | -7.204% | -3.716% | -17.665% | 0.35 | 5.98% |

### `mom_long_consol_1d_30` — 1d Long consolidation (30d range<=40%) breakout
- **Verdict:** NEAR-PASSER (holdout passed, primary failed): Holdout +11.002% (PF 3.38), Primary agg -1.141% (IS -1.238%, OOS -1.001%).

| Set | Coin | Bars | Trades | WR | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Primary | BTCUSDT | 730 | 10 | 40.0% | -0.07% | -0.026% | -0.002% | -0.083% | 0.99 | 5.01% |
| Primary | ETHUSDT | 730 | 9 | 33.3% | -1.87% | -1.232% | -1.563% | -0.569% | 0.80 | 5.80% |
| Primary | SOLUSDT | 730 | 7 | 42.9% | -1.11% | -0.722% | -1.892% | +0.837% | 0.79 | 4.14% |
| Primary | PNUTUSDT | 730 | 2 | 0.0% | -0.36% | -1.203% | -0.824% | -1.582% | 0.00 | 0.36% |
| Primary | MIRAUSDT | 453 | 1 | 0.0% | -0.78% | -5.564% | +0.000% | -5.564% | 0.00 | 0.78% |
| Primary | BMTUSDT | 645 | 1 | 0.0% | -2.03% | -16.091% | +0.000% | -16.091% | 0.00 | 2.03% |
| Primary | HOMEUSDT | 559 | 2 | 0.0% | -3.83% | -13.751% | -15.913% | -11.590% | 0.00 | 3.83% |
| Primary | BANKUSDT | 405 | 2 | 0.0% | -3.77% | -14.834% | -14.834% | +0.000% | 0.00 | 3.77% |
| Primary | INITUSDT | 608 | 3 | 33.3% | +1.34% | +2.783% | -15.210% | +38.768% | 1.33 | 4.06% |
| Primary | LAYERUSDT | 680 | 4 | 50.0% | +12.61% | +18.144% | +38.288% | -2.000% | 6.05 | 1.42% |
| Primary | GTCUSDT | 730 | 1 | 0.0% | -2.03% | -14.986% | -14.986% | +0.000% | 0.00 | 2.03% |
| Primary | MEMEUSDT | 730 | 2 | 0.0% | -3.25% | -9.258% | +0.000% | -9.258% | 0.00 | 3.25% |
| Holdout | ZKCUSDT | 464 | 1 | 0.0% | -0.32% | -2.640% | +0.000% | -2.640% | 0.00 | 0.32% |
| Holdout | KATUSDT | 280 | 1 | 0.0% | -2.05% | -11.744% | -11.744% | +0.000% | 0.00 | 2.05% |
| Holdout | ZECUSDT | 730 | 3 | 100.0% | +21.27% | +32.951% | +6.234% | +86.387% | 99.00 | 0.00% |
| Holdout | GALAUSDT | 730 | 2 | 0.0% | -2.51% | -7.712% | -8.253% | -7.170% | 0.00 | 2.51% |
| Holdout | WLDUSDT | 730 | 2 | 100.0% | +3.27% | +9.813% | +18.945% | +0.680% | 99.00 | 0.00% |
| Holdout | EULUSDT | 436 | 1 | 100.0% | +21.37% | +111.619% | +111.619% | +0.000% | 99.00 | 0.00% |
| Holdout | SUIUSDT | 730 | 5 | 20.0% | -3.73% | -4.124% | -9.390% | +3.775% | 0.51 | 5.61% |
| Holdout | NEARUSDT | 730 | 5 | 40.0% | +22.64% | +28.966% | -9.511% | +54.617% | 4.91 | 3.73% |
| Holdout | DOGEUSDT | 730 | 3 | 100.0% | +5.07% | +7.016% | +5.346% | +7.851% | 99.00 | 0.00% |
| Holdout | AVAXUSDT | 730 | 6 | 16.7% | -5.69% | -4.416% | -5.444% | -3.389% | 0.14 | 5.69% |

## Whale metric A/B test (retained record)

- Tested on `squeeze_1d_bb30_atr25` using real Binance `1d` `takerBuyBaseAssetVolume`: baseline `+3.135%` primary / `+4.399%` holdout vs soft whale nudge `+3.135%` / `+4.399%` (lower dollar return) vs veto `+3.092%` / `+4.375%`. **Whale score component dropped from Krutons; live scanner display and Manual Trading hint kept.**

## Honest notes
- **Mean reversion** remains hard-paused on majors (`BTCUSDT`, `ETHUSDT`, `SOLUSDT`) and restricted to `ranging` regimes in the live engine.
- **Binance public OI cap:** `openInterestHist` returns ~30d rolling history, so OI-divergence samples are inherently small.
- **No real money, exchange accounts, or API keys are used anywhere.**

## Round 3 — Funding Carry, Uptrend Dip-Buying & Squeeze Confluence (2026-12-22T21:49:59.196Z)

### Round 2 Funding-Filter Audit (`squeeze_1d_funding_filter_01` / `02`)
- **Primary squeeze entries audited:** 183 (14 with funding history in window). **Skipped at `+0.01%`: `0` | Skipped at `+0.02%`: `0`** | Funding range: `-0.0649%` to `0.01%`.
- **Holdout squeeze entries audited:** 187 (26 with funding history). **Skipped at `+0.01%`: `0` | Skipped at `+0.02%`: `0`** | Funding range: `-0.0074%` to `0.01%`.
- **Honest verdict:** Because the filter skipped **0 trades**, `squeeze_1d_funding_filter_01` and `squeeze_1d_funding_filter_02` are **NOT distinct variants** — they are identical aliases of plain `squeeze_1d_bb30_atr25`.

### Round 3 — Per-family verdicts
- **1. Funding-rate carry**: Still **DISABLED** — 0 variants passed.
- **2. Dip-buying (uptrend)**: Still **DISABLED** — 0 variants passed.
- **3. Squeeze confluence**: **PASSED (`squeeze_conf_1d_4h_uptrend`, `squeeze_conf_1d_vol_fund`, `squeeze_conf_1d_4h_up_vol`)**

### Round 3 — All variants tested (locked gate: 0.1% fee + 10 bps slip/side, 65/35 IS/OOS, clean 12-coin holdout)

| Family | Variant | Prim T | Prim WR | Prim Ret | Prim Exp | Prim IS | Prim OOS | Prim PF | Prim DD | Non-INIT | Hold T | Hold Exp | Hold IS | Hold OOS | Hold PF | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1. Funding-rate carry | Delta-neutral long spot + short perp: enter FR>=+0.05%/8h, exit <+0.02% | 0 | 0.0% | +0.00% | +0.000% | +0.000% | +0.000% | 0.00 | 0.00% | +0.000% (0t) | 1 | -0.359% | +0.000% | -0.359% | 0.00 | **DISABLED** |
| 1. Funding-rate carry | Delta-neutral long spot + short perp: enter FR>=+0.10%/8h, exit <+0.02% | 0 | 0.0% | +0.00% | +0.000% | +0.000% | +0.000% | 0.00 | 0.00% | +0.000% (0t) | 0 | +0.000% | +0.000% | +0.000% | 0.00 | **DISABLED** |
| 1. Funding-rate carry | Delta-neutral carry: enter FR>=+0.05%/8h AND daily close > EMA50, exit <+0.02% | 0 | 0.0% | +0.00% | +0.000% | +0.000% | +0.000% | 0.00 | 0.00% | +0.000% (0t) | 0 | +0.000% | +0.000% | +0.000% | 0.00 | **DISABLED** |
| 1. Funding-rate carry | Delta-neutral carry (diagnostic): enter FR>=+0.03%/8h, exit <+0.01% | 3 | 0.0% | -0.28% | -0.374% | -0.379% | -0.372% | 0.00 | 0.28% | -0.374% (3t) | 8 | -0.356% | +0.000% | -0.356% | 0.00 | **DISABLED** |
| 2. Dip-buying (uptrend) | 1d Pullback to 50d MA (>200d MA) + bounce, swing stop / swing target | 26 | 30.8% | -2.92% | +0.036% | -4.446% | +6.148% | 0.91 | 16.72% | -3.269% (25t) | 40 | -6.900% | -9.458% | -2.150% | 0.56 | **DISABLED** |
| 2. Dip-buying (uptrend) | 1d Pullback to 50d MA (>200d MA) + bounce, 1.5x ATR stop / 2.0x ATR target | 39 | 53.8% | -5.14% | +2.384% | -4.340% | +8.148% | 0.85 | 11.36% | -0.088% (35t) | 41 | -5.351% | -5.985% | -4.129% | 0.62 | **DISABLED** |
| 2. Dip-buying (uptrend) | 1d Pullback to 20d EMA (>200d MA) + bounce, swing stop / swing target | 42 | 33.3% | -13.06% | -2.842% | -6.994% | +4.632% | 0.75 | 25.14% | -4.809% (39t) | 55 | -5.184% | -6.912% | -2.387% | 0.74 | **DISABLED** |
| 2. Dip-buying (uptrend) | 1d Pullback to 20d EMA (>200d MA) + bounce, 1.5x ATR stop / 2.0x ATR target | 62 | 53.2% | -9.47% | +0.757% | -5.148% | +5.947% | 0.83 | 22.36% | -1.380% (55t) | 65 | -4.739% | -4.557% | -5.181% | 0.63 | **DISABLED** |
| 2. Dip-buying (uptrend) | 1d Deep dip 3-5%+ below 50d MA (>200d MA) + bounce, swing stop / target | 18 | 33.3% | +9.09% | +5.775% | -1.576% | +17.328% | 1.42 | 11.99% | +2.723% (17t) | 31 | -7.209% | -7.243% | -7.092% | 0.58 | **DISABLED** |
| 2. Dip-buying (uptrend) | 1d Deep dip 3-5%+ below 50d MA (>200d MA) + bounce, 1.5x ATR stop / 2.5x ATR target | 25 | 44.0% | +0.86% | +4.360% | -0.939% | +11.105% | 1.04 | 8.19% | -0.100% (21t) | 34 | -5.388% | -6.367% | -2.207% | 0.60 | **DISABLED** |
| 3. Squeeze confluence | BASELINE: plain squeeze_1d_bb30_atr25 (reference) | 93 | 34.4% | +54.19% | +3.135% | +1.004% | +8.930% | 1.78 | 26.98% | +3.224% (85t) | 95 | +4.399% | +3.403% | +8.381% | 2.05 | **BASELINE** |
| 3. Squeeze confluence | (a) Daily squeeze + 4h squeeze firing together (both BB<=30th) | 22 | 22.7% | +20.57% | +4.812% | -5.159% | +31.400% | 2.05 | 17.08% | +5.041% (19t) | 21 | +3.436% | +7.082% | -3.855% | 1.88 | **DISABLED** |
| 3. Squeeze confluence | (b) Daily squeeze + 4h uptrend alignment (close > EMA50 > EMA200) | 41 | 39.0% | +60.35% | +9.463% | +7.418% | +11.611% | 3.06 | 12.58% | +10.593% (34t) | 34 | +10.691% | +9.469% | +12.239% | 3.80 | **ENABLED** |
| 3. Squeeze confluence | (c) Daily squeeze + vol surge>=1.5x + funding filter (<=+0.02%/8h) | 68 | 30.9% | +9.65% | +1.181% | +1.541% | +0.253% | 1.16 | 29.84% | +1.749% (62t) | 74 | +5.954% | +3.955% | +14.518% | 2.62 | **ENABLED** |
| 3. Squeeze confluence | (d) Daily squeeze + 4h uptrend + vol surge>=1.25x | 35 | 37.1% | +17.82% | +4.379% | +8.250% | +0.281% | 1.70 | 11.31% | +6.176% (29t) | 31 | +12.533% | +9.414% | +17.472% | 4.31 | **ENABLED** |

### Family 1 — Funding Income vs Price P&L (incl. both-leg fees/slippage)

| Variant | Prim Trades | Prim Funding Income | Prim Price + Fees/Slip | Prim Net | Hold Trades | Hold Funding Income | Hold Price + Fees/Slip | Hold Net |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `carry_fr05_hold02` | 0 | — | — | +$0.00 | 1 | +$1.05 | -$10.02 | -$8.97 |
| `carry_fr10_hold02` | 0 | — | — | +$0.00 | 0 | — | — | +$0.00 |
| `carry_fr05_uptrend` | 0 | — | — | +$0.00 | 0 | — | — | +$0.00 |
| `carry_fr03_hold01_diag` | 3 | +$1.76 | -$29.83 | -$28.07 | 8 | +$8.24 | -$79.50 | -$71.25 |

### Round 3 — Walk-forward validation (3 chronological folds — passers & near-passers)

| Variant | Status | Fold 1 (early) | Fold 2 (mid) | Fold 3 (recent) | Verdict |
| --- | --- | --- | --- | --- | --- |
| `squeeze_conf_1d_4h_uptrend` | ENABLED | 23t +0.10% (PF 0.66) | 21t +14.87% (PF 6.19) | 31t +14.09% (PF 5.12) | ENABLED: Passed Primary (agg +9.463%, IS +7.418%, OOS +11.611%), non-INIT (+10.593%), AND clean 12-coin holdout (agg +10.691%, IS +9.469%, OOS +12.239%). |
| `squeeze_conf_1d_vol_fund` | ENABLED | 40t +0.33% (PF 1.21) | 57t +0.57% (PF 1.01) | 45t +10.56% (PF 4.05) | ENABLED: Passed Primary (agg +1.181%, IS +1.541%, OOS +0.253%), non-INIT (+1.749%), AND clean 12-coin holdout (agg +5.954%, IS +3.955%, OOS +14.518%). |
| `squeeze_conf_1d_4h_up_vol` | ENABLED | 21t +0.59% (PF 0.73) | 18t +16.87% (PF 7.99) | 27t +8.36% (PF 3.28) | ENABLED: Passed Primary (agg +4.379%, IS +8.250%, OOS +0.281%), non-INIT (+6.176%), AND clean 12-coin holdout (agg +12.533%, IS +9.414%, OOS +17.472%). |

### Round 3 — Per-coin tables (passers & top candidates)

#### `squeeze_conf_1d_4h_uptrend` — (b) Daily squeeze + 4h uptrend alignment (close > EMA50 > EMA200)
- **Verdict:** ENABLED: Passed Primary (agg +9.463%, IS +7.418%, OOS +11.611%), non-INIT (+10.593%), AND clean 12-coin holdout (agg +10.691%, IS +9.469%, OOS +12.239%).

| Set | Coin | Bars | Trades | WR | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Primary | BTCUSDT | 730 | 3 | 33.3% | +1.47% | +1.958% | -2.608% | +4.241% | 1.89 | 1.66% |
| Primary | ETHUSDT | 730 | 4 | 25.0% | -0.80% | -1.381% | -6.652% | +3.890% | 0.71 | 2.75% |
| Primary | SOLUSDT | 730 | 4 | 75.0% | +1.87% | +1.342% | +1.749% | +1.206% | 2.39 | 1.34% |
| Primary | PNUTUSDT | 730 | 2 | 50.0% | +2.05% | +5.942% | -0.824% | +12.709% | 21.88 | 0.10% |
| Primary | MIRAUSDT | 453 | 2 | 50.0% | -0.05% | -0.164% | -6.761% | +6.432% | 0.95 | 0.92% |
| Primary | BMTUSDT | 645 | 6 | 50.0% | +32.11% | +25.982% | -4.417% | +56.381% | 12.10 | 2.78% |
| Primary | HOMEUSDT | 559 | 1 | 0.0% | -1.17% | -5.614% | -5.614% | +0.000% | 0.00 | 1.17% |
| Primary | BANKUSDT | 405 | 3 | 66.7% | +11.38% | +39.495% | +39.495% | +0.000% | 6.62 | 2.03% |
| Primary | INITUSDT | 608 | 7 | 28.6% | +3.68% | +3.977% | -9.372% | +21.777% | 1.52 | 7.01% |
| Primary | LAYERUSDT | 680 | 3 | 33.3% | +11.44% | +21.966% | +36.191% | -6.484% | 4.53 | 1.62% |
| Primary | GTCUSDT | 730 | 5 | 20.0% | -0.62% | +2.604% | +47.816% | -8.699% | 0.88 | 4.98% |
| Primary | MEMEUSDT | 730 | 1 | 0.0% | -1.00% | -4.805% | -4.805% | +0.000% | 0.00 | 1.00% |
| Holdout | ZKCUSDT | 464 | 4 | 50.0% | +6.35% | +9.339% | -2.728% | +45.537% | 2.98 | 3.18% |
| Holdout | STOUSDT | 600 | 2 | 50.0% | +1.34% | +7.022% | +20.726% | -6.682% | 2.00 | 1.30% |
| Holdout | KATUSDT | 280 | 1 | 0.0% | -2.05% | -11.744% | -11.744% | +0.000% | 0.00 | 2.05% |
| Holdout | ZECUSDT | 730 | 4 | 75.0% | +23.72% | +28.917% | +17.518% | +40.316% | 30.46 | 0.77% |
| Holdout | RESOLVUSDT | 560 | 2 | 50.0% | +2.69% | +11.109% | +27.838% | -5.620% | 4.04 | 0.86% |
| Holdout | GALAUSDT | 730 | 1 | 100.0% | +0.64% | +3.869% | +3.869% | +0.000% | 99.00 | 0.00% |
| Holdout | WLDUSDT | 730 | 2 | 50.0% | -0.80% | -2.651% | +0.000% | -2.651% | 0.09 | 0.88% |
| Holdout | EULUSDT | 436 | 3 | 66.7% | +4.96% | +14.372% | +25.024% | -6.933% | 4.84 | 1.22% |
| Holdout | SUIUSDT | 730 | 4 | 25.0% | +1.01% | -0.517% | +9.469% | -10.504% | 1.19 | 3.91% |
| Holdout | NEARUSDT | 730 | 4 | 50.0% | +32.15% | +41.065% | +30.553% | +51.576% | 18.81 | 1.27% |
| Holdout | DOGEUSDT | 730 | 3 | 66.7% | +0.34% | +0.457% | -2.529% | +6.430% | 1.20 | 1.66% |
| Holdout | AVAXUSDT | 730 | 4 | 0.0% | -4.28% | -4.823% | -6.335% | -3.312% | 0.00 | 4.28% |

#### `squeeze_conf_1d_vol_fund` — (c) Daily squeeze + vol surge>=1.5x + funding filter (<=+0.02%/8h)
- **Verdict:** ENABLED: Passed Primary (agg +1.181%, IS +1.541%, OOS +0.253%), non-INIT (+1.749%), AND clean 12-coin holdout (agg +5.954%, IS +3.955%, OOS +14.518%).

| Set | Coin | Bars | Trades | WR | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Primary | BTCUSDT | 730 | 6 | 16.7% | -1.94% | -1.455% | -4.247% | +12.501% | 0.62 | 5.07% |
| Primary | ETHUSDT | 730 | 10 | 30.0% | +0.36% | -0.580% | -1.697% | +3.890% | 1.04 | 6.87% |
| Primary | SOLUSDT | 730 | 6 | 50.0% | -0.39% | -1.169% | -4.583% | +5.659% | 0.89 | 3.61% |
| Primary | PNUTUSDT | 730 | 9 | 22.2% | +0.41% | -0.590% | +0.340% | -3.847% | 1.05 | 5.22% |
| Primary | MIRAUSDT | 453 | 2 | 100.0% | +1.99% | +8.771% | +11.110% | +6.432% | 99.00 | 0.00% |
| Primary | BMTUSDT | 645 | 6 | 16.7% | -5.40% | -6.210% | -8.850% | -3.570% | 0.13 | 6.09% |
| Primary | HOMEUSDT | 559 | 1 | 0.0% | -1.53% | -7.931% | +0.000% | -7.931% | 0.00 | 1.53% |
| Primary | BANKUSDT | 405 | 5 | 40.0% | +8.52% | +18.397% | +26.745% | -14.995% | 2.60 | 3.31% |
| Primary | INITUSDT | 608 | 6 | 16.7% | -4.57% | -4.688% | -12.115% | +10.167% | 0.37 | 7.26% |
| Primary | LAYERUSDT | 680 | 5 | 20.0% | +10.00% | +11.070% | +15.459% | -6.484% | 3.14 | 3.06% |
| Primary | GTCUSDT | 730 | 6 | 50.0% | +2.65% | +4.698% | +11.311% | -1.915% | 1.56 | 2.03% |
| Primary | MEMEUSDT | 730 | 6 | 33.3% | -0.43% | -2.100% | -2.100% | +0.000% | 0.90 | 3.82% |
| Holdout | ZKCUSDT | 464 | 3 | 33.3% | -1.28% | -0.729% | -0.942% | -0.302% | 0.40 | 2.11% |
| Holdout | STOUSDT | 600 | 7 | 14.3% | -5.58% | -5.005% | -4.726% | -6.682% | 0.32 | 6.91% |
| Holdout | KATUSDT | 280 | 3 | 0.0% | -4.51% | -8.259% | -8.259% | +0.000% | 0.00 | 4.51% |
| Holdout | ZECUSDT | 730 | 8 | 62.5% | +29.08% | +19.133% | +9.525% | +86.387% | 8.95 | 1.80% |
| Holdout | RESOLVUSDT | 560 | 6 | 33.3% | -1.04% | +1.524% | +2.953% | -5.620% | 0.78 | 2.96% |
| Holdout | GALAUSDT | 730 | 5 | 60.0% | -1.80% | -2.500% | +0.473% | -14.394% | 0.40 | 2.33% |
| Holdout | WLDUSDT | 730 | 6 | 66.7% | +3.50% | +4.250% | +3.411% | +5.928% | 2.80 | 1.87% |
| Holdout | EULUSDT | 436 | 3 | 66.7% | +23.37% | +45.519% | +71.746% | -6.933% | 19.10 | 1.04% |
| Holdout | SUIUSDT | 730 | 7 | 71.4% | +11.49% | +6.488% | +4.537% | +18.196% | 4.48 | 2.05% |
| Holdout | NEARUSDT | 730 | 12 | 25.0% | +23.89% | +9.756% | +1.549% | +34.375% | 3.38 | 8.03% |
| Holdout | DOGEUSDT | 730 | 8 | 50.0% | +7.78% | +4.622% | +3.262% | +14.139% | 2.69 | 4.24% |
| Holdout | AVAXUSDT | 730 | 6 | 50.0% | -0.81% | -1.444% | -2.428% | +3.475% | 0.82 | 2.05% |

#### `squeeze_conf_1d_4h_up_vol` — (d) Daily squeeze + 4h uptrend + vol surge>=1.25x
- **Verdict:** ENABLED: Passed Primary (agg +4.379%, IS +8.250%, OOS +0.281%), non-INIT (+6.176%), AND clean 12-coin holdout (agg +12.533%, IS +9.414%, OOS +17.472%).

| Set | Coin | Bars | Trades | WR | Return % | Exp % | IS Exp % | OOS Exp % | PF | Max DD % |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Primary | BTCUSDT | 730 | 2 | 50.0% | +2.31% | +4.622% | -3.256% | +12.501% | 3.84 | 0.81% |
| Primary | ETHUSDT | 730 | 4 | 25.0% | -0.80% | -1.381% | -6.652% | +3.890% | 0.71 | 2.75% |
| Primary | SOLUSDT | 730 | 4 | 75.0% | +1.87% | +1.342% | +1.749% | +1.206% | 2.39 | 1.34% |
| Primary | PNUTUSDT | 730 | 2 | 0.0% | -0.36% | -1.203% | -0.824% | -1.582% | 0.00 | 0.36% |
| Primary | MIRAUSDT | 453 | 2 | 50.0% | -0.05% | -0.164% | -6.761% | +6.432% | 0.95 | 0.92% |
| Primary | BMTUSDT | 645 | 4 | 50.0% | -1.21% | -2.514% | +0.653% | -3.570% | 0.44 | 2.03% |
| Primary | HOMEUSDT | 559 | 1 | 0.0% | -1.17% | -5.614% | -5.614% | +0.000% | 0.00 | 1.17% |
| Primary | BANKUSDT | 405 | 3 | 66.7% | +9.26% | +32.358% | +32.358% | +0.000% | 5.57 | 2.03% |
| Primary | INITUSDT | 608 | 6 | 16.7% | -4.89% | -4.305% | -10.355% | +7.793% | 0.36 | 7.58% |
| Primary | LAYERUSDT | 680 | 3 | 33.3% | +11.44% | +21.966% | +36.191% | -6.484% | 4.53 | 1.62% |
| Primary | GTCUSDT | 730 | 4 | 25.0% | +1.42% | +6.361% | +47.816% | -7.457% | 1.45 | 3.03% |
| Holdout | ZKCUSDT | 464 | 4 | 50.0% | +6.11% | +9.078% | -3.075% | +45.537% | 2.77 | 3.42% |
| Holdout | STOUSDT | 600 | 2 | 50.0% | +1.34% | +7.022% | +20.726% | -6.682% | 2.00 | 1.30% |
| Holdout | KATUSDT | 280 | 1 | 0.0% | -2.05% | -11.744% | -11.744% | +0.000% | 0.00 | 2.05% |
| Holdout | ZECUSDT | 730 | 3 | 100.0% | +24.52% | +40.474% | +17.518% | +86.387% | 99.00 | 0.00% |
| Holdout | RESOLVUSDT | 560 | 2 | 50.0% | +2.69% | +11.109% | +27.838% | -5.620% | 4.04 | 0.86% |
| Holdout | GALAUSDT | 730 | 1 | 100.0% | +0.64% | +3.869% | +3.869% | +0.000% | 99.00 | 0.00% |
| Holdout | WLDUSDT | 730 | 2 | 50.0% | -0.80% | -2.651% | +0.000% | -2.651% | 0.09 | 0.88% |
| Holdout | EULUSDT | 436 | 3 | 66.7% | +4.96% | +14.372% | +25.024% | -6.933% | 4.84 | 1.22% |
| Holdout | SUIUSDT | 730 | 4 | 25.0% | +1.01% | -0.517% | +9.469% | -10.504% | 1.19 | 3.91% |
| Holdout | NEARUSDT | 730 | 3 | 66.7% | +33.84% | +60.590% | +30.553% | +120.665% | 309.46 | 0.11% |
| Holdout | DOGEUSDT | 730 | 3 | 66.7% | +0.34% | +0.457% | -2.529% | +6.430% | 1.20 | 1.66% |
| Holdout | AVAXUSDT | 730 | 3 | 0.0% | -3.79% | -5.494% | -6.335% | -3.813% | 0.00 | 3.79% |

## Round 4 — Near-Passer Rescue & Strict 3-Fold Walk-Forward (2026-12-22T22:15:11.088Z)

Rule: A variant is **ENABLED** only if it passes **all 7 locked gates AND all 3/3 individual walk-forward folds** (no fold averaging).

### Per-family verdict
- **Mean reversion**: Still **DISABLED** — no variant passed all 7 gates + 3/3 walk-forward folds (regime luck).
- **Momentum breakout**: Still **DISABLED** — no variant passed all 7 gates + 3/3 walk-forward folds (regime luck).
- **Donchian**: Still **DISABLED** — no variant passed all 7 gates + 3/3 walk-forward folds (regime luck).
- **RS rotation**: Still **DISABLED** — no variant passed all 7 gates + 3/3 walk-forward folds (regime luck).

### Complete Round 4 Table (12 near-passers + 8 targeted rescue fixes)

| Kind | Family | Variant | Prim T | Prim Exp (IS / OOS) | Prim PF | Non-INIT | Hold T | Hold Exp (IS / OOS) | Fold 1 | Fold 2 | Fold 3 | WF | Verdict |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | :---: | --- |
| Near | Mean reversion | 1d Hurst<0.5 + z<=-2.2 (exit BB mid) | 27 | +1.41% (+2.7% / -4.4%) | 1.08 | -1.31% (22t) | 25 | +5.19% (+7.9% / +1.7%) | 11t +11.5% PASS | 23t +3.4% PASS | 18t -2.1% FAIL | 2/3 | **REJECTED** |
| Near | Momentum breakout | 1d 30d consolidation (<=40%) breakout | 44 | -1.14% (-1.2% / -1.0%) | 0.88 | -1.43% (41t) | 29 | +11.00% (+4.3% / +18.2%) | 19t +1.5% PASS | 16t -9.6% FAIL | 38t +10.4% PASS | 2/3 | **REJECTED** |
| Near | Momentum breakout | 4h 120-bar consolidation (<=35%) breakout | 64 | -0.11% (+1.3% / -3.5%) | 0.95 | +0.19% (60t) | 52 | +1.79% (+1.6% / +3.0%) | 39t -0.2% FAIL | 29t -0.3% FAIL | 48t +2.2% PASS | 1/3 | **REJECTED** |
| Near | Donchian | 1d 100d Donchian / 20d exit + 3.0x ATR, BTC>200d | 19 | -2.53% (-5.5% / +0.1%) | 0.93 | -7.94% (17t) | 14 | +26.06% (+37.8% / +10.4%) | 17t +14.9% PASS | 0t +0.0% FAIL | 16t +4.0% PASS | 2/3 | **REJECTED** |
| Near | Donchian | 1d 55d Donchian BTC>200d — ATR-trail only | 25 | +1.52% (-2.8% / +4.4%) | 1.61 | -4.14% (23t) | 21 | +18.75% (+28.5% / +9.9%) | 19t +14.3% PASS | 0t +0.0% FAIL | 27t +5.9% PASS | 2/3 | **REJECTED** |
| Near | Donchian | 1d 55d Donchian BTC>200d — 20d channel exit only | 19 | -4.95% (-7.0% / -3.5%) | 0.74 | -8.45% (18t) | 18 | +34.62% (+69.0% / +7.1%) | 15t +34.1% PASS | 0t +0.0% FAIL | 22t +0.8% PASS | 2/3 | **REJECTED** |
| Near | Donchian | 1d Donchian(20/10) from BB<=30th pct (closest) | 67 | +1.42% (+2.0% / -0.2%) | 1.21 | +1.14% (62t) | 74 | +3.54% (+3.7% / +2.6%) | 47t +2.8% PASS | 39t -3.0% FAIL | 55t +6.2% PASS | 2/3 | **REJECTED** |
| Near | Donchian | 4h 120/40 Donchian, BTC>200d MA | 45 | -2.45% (+5.5% / -3.7%) | 0.48 | -1.22% (32t) | 34 | +2.99% (+5.5% / +1.9%) | 28t +4.2% PASS | 43t -2.1% FAIL | 8t -4.2% FAIL | 1/3 | **REJECTED** |
| Near | RS rotation | 1d Weekly Top-2 30d mom/ATR, BTC>EMA50 | 38 | -0.85% (-0.2% / -2.3%) | 0.87 | -0.72% (37t) | 39 | +0.81% (-1.7% / +8.1%) | 32t +0.0% PASS | 12t -6.5% FAIL | 33t +2.3% PASS | 2/3 | **REJECTED** |
| Near | RS rotation | 1d Weekly Top-2 60d mom/ATR, BTC>EMA50 | 23 | -3.57% (-1.7% / -7.1%) | 0.59 | -3.57% (23t) | 33 | -2.13% (-2.7% / -0.2%) | 25t -1.5% FAIL | 7t -9.7% FAIL | 24t -2.0% FAIL | 0/3 | **REJECTED** |
| Near | RS rotation | 1d Biweekly Top-2 45d mom/ATR, BTC>EMA50 | 21 | -3.87% (-2.9% / -6.3%) | 0.63 | -3.73% (20t) | 21 | +17.40% (+19.4% / +13.4%) | 19t +12.3% PASS | 6t -6.8% FAIL | 17t +5.4% PASS | 2/3 | **REJECTED** |
| Near | RS rotation | 1d Weekly Top-2 30d mom/ATR, BTC>200d | 10 | -14.19% (-10.5% / -14.6%) | 0.16 | -8.79% (7t) | 10 | +24.85% (+44.7% / +19.9%) | 3t +26.3% PASS | 0t +0.0% FAIL | 17t +1.6% PASS | 2/3 | **REJECTED** |
| Fix | Donchian | FIX: 1d Donchian(20/10) BB<=35th pct + 2.0x ATR trail | 76 | +1.38% (+3.8% / -4.5%) | 1.23 | +1.89% (71t) | 81 | +2.50% (+3.1% / -0.4%) | 53t +3.6% PASS | 40t -1.8% FAIL | 64t +2.9% PASS | 2/3 | **REJECTED** |
| Fix | Donchian | FIX: 1d Donchian(20/10) BB<=35th + 2.0x ATR + vol>=1.25x | 67 | +1.78% (+4.5% / -4.6%) | 1.27 | +2.41% (63t) | 73 | +3.25% (+3.5% / +2.1%) | 46t +4.3% PASS | 39t -1.9% FAIL | 55t +4.2% PASS | 2/3 | **REJECTED** |
| Fix | RS rotation | FIX: 1d Weekly Top-1 (vs Top-2) 30d mom/ATR, BTC>EMA50 | 23 | +8.20% (-1.3% / +20.6%) | 3.01 | +8.20% (23t) | 24 | +4.36% (+2.9% / +8.8%) | 22t -0.1% FAIL | 5t -9.6% FAIL | 20t +17.2% PASS | 1/3 | **REJECTED** |
| Fix | RS rotation | FIX: 1d Weekly Top-2 90d mom/ATR, BTC>EMA50 | 23 | -3.06% (-1.1% / -7.5%) | 0.66 | -2.94% (22t) | 32 | +3.70% (+4.4% / +2.5%) | 25t +1.2% PASS | 6t -10.0% FAIL | 24t +3.3% PASS | 2/3 | **REJECTED** |
| Fix | Momentum breakout | FIX: 1d 30d consol (<=40%) + close>EMA200 | 12 | -2.96% (-1.9% / -3.8%) | 0.47 | -2.96% (12t) | 12 | +21.58% (+8.8% / +47.1%) | 11t +0.2% PASS | 0t +0.0% FAIL | 13t +17.0% PASS | 2/3 | **REJECTED** |
| Fix | Momentum breakout | FIX: 4h 120-bar consol (<=35%) + close>EMA200 | 60 | +0.07% (+1.9% / -4.1%) | 1.02 | +0.40% (56t) | 48 | +2.43% (+2.3% / +3.0%) | 56t +0.3% PASS | 8t +2.8% PASS | 44t +1.9% PASS | 3/3 | **REJECTED** |
| Fix | Mean reversion | FIX: 1d Hurst<0.5 z<=-2.2 -> exit upper BB | 25 | +2.46% (+5.0% / -7.7%) | 1.00 | -1.90% (21t) | 23 | +4.42% (+5.5% / +2.7%) | 9t +9.3% PASS | 22t +5.0% PASS | 17t -1.8% FAIL | 2/3 | **REJECTED** |
| Fix | Mean reversion | FIX: 1d Hurst<0.5 z<=-2.2 -> upper BB + 2.5x ATR trail | 27 | +5.84% (+8.7% / -6.7%) | 1.65 | +2.23% (23t) | 25 | +3.76% (+0.9% / +7.5%) | 14t +7.0% PASS | 20t +6.6% PASS | 18t +1.2% PASS | 3/3 | **REJECTED** |

### Detailed verdicts
- **`mr_1d_hurst_z22_bb`**: REJECTED (regime luck / gate fail): primary failed (agg 1.41%, IS 2.72%, OOS -4.37%, PF 1.08); non-INIT failed (-1.31%, 22t); WF 2/3 folds positive.
- **`mom_long_consol_1d_30`**: REJECTED (regime luck / gate fail): primary failed (agg -1.14%, IS -1.24%, OOS -1.00%, PF 0.88); non-INIT failed (-1.43%, 41t); WF 2/3 folds positive.
- **`mom_long_consol_4h_120`**: REJECTED (regime luck / gate fail): primary failed (agg -0.11%, IS 1.31%, OOS -3.47%, PF 0.95); WF 1/3 folds positive.
- **`don_1d_100_20_btc200`**: REJECTED (regime luck / gate fail): primary failed (agg -2.53%, IS -5.51%, OOS 0.15%, PF 0.93); non-INIT failed (-7.94%, 17t); WF 2/3 folds positive.
- **`don_1d_55_btc200_atr_only`**: REJECTED (regime luck / gate fail): primary failed (agg 1.52%, IS -2.80%, OOS 4.40%, PF 1.61); non-INIT failed (-4.14%, 23t); WF 2/3 folds positive.
- **`don_1d_55_btc200_chan_only`**: REJECTED (regime luck / gate fail): primary failed (agg -4.95%, IS -6.97%, OOS -3.48%, PF 0.74); non-INIT failed (-8.45%, 18t); WF 2/3 folds positive.
- **`don_1d_20_10_squeeze_only`**: REJECTED (regime luck / gate fail): primary failed (agg 1.42%, IS 2.00%, OOS -0.16%, PF 1.21); WF 2/3 folds positive.
- **`don_4h_120_40_btc200`**: REJECTED (regime luck / gate fail): primary failed (agg -2.45%, IS 5.50%, OOS -3.67%, PF 0.48); non-INIT failed (-1.22%, 32t); WF 1/3 folds positive.
- **`rs_w_top2_30d_atr_btc50`**: REJECTED (regime luck / gate fail): primary failed (agg -0.85%, IS -0.20%, OOS -2.25%, PF 0.87); non-INIT failed (-0.72%, 37t); holdout failed (agg 0.81%, IS -1.69%, OOS 8.05%); WF 2/3 folds positive.
- **`rs_w_top2_60d_atr_btc50`**: REJECTED (regime luck / gate fail): primary failed (agg -3.57%, IS -1.70%, OOS -7.09%, PF 0.59); non-INIT failed (-3.57%, 23t); holdout failed (agg -2.13%, IS -2.73%, OOS -0.23%); WF 0/3 folds positive.
- **`rs_2w_top2_45d_atr_btc50`**: REJECTED (regime luck / gate fail): primary failed (agg -3.87%, IS -2.90%, OOS -6.30%, PF 0.63); non-INIT failed (-3.73%, 20t); WF 2/3 folds positive.
- **`rs_w_top2_30d_atr_btc200`**: REJECTED (regime luck / gate fail): primary failed (agg -14.19%, IS -10.47%, OOS -14.60%, PF 0.16); non-INIT failed (-8.79%, 7t); WF 2/3 folds positive.
- **`don_fix_bb35_atr20`**: REJECTED (regime luck / gate fail): primary failed (agg 1.38%, IS 3.78%, OOS -4.50%, PF 1.23); holdout failed (agg 2.50%, IS 3.10%, OOS -0.37%); WF 2/3 folds positive.
- **`don_fix_bb35_atr20_vol125`**: REJECTED (regime luck / gate fail): primary failed (agg 1.78%, IS 4.51%, OOS -4.65%, PF 1.27); WF 2/3 folds positive.
- **`rs_fix_w_top1_30d_atr`**: REJECTED (regime luck / gate fail): primary failed (agg 8.20%, IS -1.35%, OOS 20.61%, PF 3.01); WF 1/3 folds positive.
- **`rs_fix_w_top2_90d_atr`**: REJECTED (regime luck / gate fail): primary failed (agg -3.06%, IS -1.14%, OOS -7.45%, PF 0.66); non-INIT failed (-2.94%, 22t); WF 2/3 folds positive.
- **`mom_fix_1d_30_ema200`**: REJECTED (regime luck / gate fail): primary failed (agg -2.96%, IS -1.85%, OOS -3.76%, PF 0.47); non-INIT failed (-2.96%, 12t); WF 2/3 folds positive.
- **`mom_fix_4h_120_ema200`**: REJECTED (regime luck / gate fail): primary failed (agg 0.07%, IS 1.85%, OOS -4.11%, PF 1.02).
- **`mr_fix_1d_hurst_opp_bb`**: REJECTED (regime luck / gate fail): primary failed (agg 2.46%, IS 5.00%, OOS -7.67%, PF 1.00); non-INIT failed (-1.90%, 21t); WF 2/3 folds positive.
- **`mr_fix_1d_hurst_opp_bb_atr`**: REJECTED (regime luck / gate fail): primary failed (agg 5.84%, IS 8.69%, OOS -6.71%, PF 1.65).

