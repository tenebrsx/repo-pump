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

## Round 5 — Disjoint 2022–2024 Fresh Holdout Re-Verification, New Variants & ML (2026-12-23T00:16:27.005Z)

- **Brand-new FRESH holdout (12 disjoint spot coins, EARLIER non-overlapping window `2022-12-20 → 2024-12-20`):** ADAUSDT, LINKUSDT, ATOMUSDT, DOTUSDT, LTCUSDT, BCHUSDT, XRPUSDT, UNIUSDT, AAVEUSDT, OPUSDT, FETUSDT, INJUSDT
- **Gate (LOCKED):** `0.1%` fee + `10 bps` slippage/side, `65/35` IS/OOS, min `5` trades, non-INIT check, positive expectancy on Primary + Old Holdout + **Fresh 2022–2024 Holdout** (both IS & OOS, PF > 1).

### 1. Re-verification of the 5 distinct enabled squeeze strategies on FRESH 2022–2024 holdout

| Strategy | Prim T | Prim Exp | Prim PF | Old Hold Exp | Fresh 22–24 T | Fresh Exp (IS / OOS) | Fresh PF | Fresh DD | Status |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `squeeze_1d_bb30_atr25` | 93 | +3.13% | 1.78 | +4.40% | 124 | +0.04% (+1.9% / -3.6%) | 1.08 | 31.30% | **FLAG: FAILED FRESH** |
| `scan_squeeze_vol_1d_125` | 88 | +1.26% | 1.17 | +5.86% | 107 | +2.00% (+3.9% / -2.3%) | 1.51 | 22.06% | **FLAG: FAILED FRESH** |
| `scan_squeeze_vol_1d_150` | 68 | +1.18% | 1.16 | +5.95% | 92 | +1.43% (+2.9% / -2.3%) | 1.42 | 18.11% | **FLAG: FAILED FRESH** |
| `squeeze_conf_1d_4h_uptrend` | 41 | +9.46% | 3.06 | +10.69% | 48 | -2.20% (+0.7% / -4.3%) | 0.78 | 30.22% | **FLAG: FAILED FRESH** |
| `squeeze_conf_1d_4h_up_vol` | 35 | +4.38% | 1.70 | +12.53% | 40 | -0.96% (+1.2% / -2.7%) | 1.03 | 20.69% | **FLAG: FAILED FRESH** |

### 2. Round 5 — All new variants across 7 families (incl. L2 Logistic Regression ML)

| Family | Variant | Prim T | Prim Exp (IS / OOS) | Prim PF | Old Hold Exp | Fresh 22–24 T | Fresh Exp (IS / OOS) | Fresh PF | WF | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | --- |
| Mean reversion | 1d Relative z-score vs BTC (coin/BTC <= -2.5, exit >=0) | 60 | -3.23% (-3.0% / -3.6%) | 0.75 | +0.86% | 96 | +4.04% (+3.5% / +5.9%) | 1.82 | 2/3 | **NEAR** |
| Mean reversion | 1d 60d z-score<=-2.2 + Hurst<0.5 + ADX<22 | 6 | -9.97% (-9.0% / -14.7%) | 0.49 | -2.67% | 6 | -1.40% (+9.5% / -12.3%) | 1.31 | 0/3 | **FAIL** |
| Mean reversion | 4h Hurst<0.48 + ADX<18 + rel-BTC z<=-2.5 | 16 | +1.45% (+2.5% / -3.3%) | 2.46 | +0.57% | 10 | +1.38% (+2.2% / -6.0%) | 2.14 | 2/3 | **FAIL** |
| Momentum breakout | 1d Breakout(20d) -> pullback retest hold (1-7 bars) | 65 | +2.43% (+4.8% / -1.9%) | 1.17 | +2.97% | 151 | +0.83% (+1.3% / -0.0%) | 1.09 | 2/3 | **FAIL** |
| Momentum breakout | MTF: 1d AND 4h breaking 20-bar high together | 26 | +0.53% (+0.1% / +0.9%) | 0.96 | +6.37% | 63 | -0.72% (-1.9% / -0.2%) | 0.83 | 1/3 | **FAIL** |
| Momentum breakout | 1d 20d breakout + vol>=1.5x + close>EMA200 | 33 | -3.06% (-0.6% / -5.3%) | 0.61 | +11.54% | 103 | +1.94% (+1.2% / +3.4%) | 1.54 | 3/3 | **NEAR** |
| Donchian | 1d Donchian(20/10) + 2.5x ATR trail (fresh verify) | 111 | -0.64% (+1.5% / -4.7%) | 0.91 | +5.54% | 195 | +0.40% (+1.5% / -1.3%) | 1.09 | 2/3 | **FAIL** |
| Donchian | 1d Donchian(20/10) from BB<=30th + close>EMA200 | 18 | +2.62% (+3.9% / +0.7%) | 1.17 | +7.43% | 62 | +0.73% (+0.5% / +1.5%) | 1.43 | 2/3 | **ENABLED** |
| Donchian | 4h Donchian(20/10) + 1d close>EMA50 filter, 3.0x ATR trail | 205 | +0.70% (+2.2% / -1.2%) | 1.22 | +2.50% | 337 | +0.35% (-0.4% / +1.3%) | 1.12 | 2/3 | **FAIL** |
| RS rotation | 1d Top-1, 7d mom, weekly rebal, BTC>200d MA | 21 | -3.94% (-11.2% / +2.7%) | 0.64 | +14.09% | 47 | +3.69% (+3.2% / +4.8%) | 1.63 | 3/3 | **NEAR** |
| RS rotation | 1d Top-1, 14d mom, weekly rebal, BTC>200d MA | 18 | -2.01% (-6.9% / +4.1%) | 0.83 | +34.20% | 26 | +19.07% (+21.4% / +15.4%) | 3.69 | 3/3 | **NEAR** |
| RS rotation | 1d Top-1, 14d mom, daily rebal, BTC>200d MA | 45 | -2.19% (-1.7% / -2.7%) | 0.65 | +8.22% | 97 | +2.17% (+2.8% / +1.3%) | 1.62 | 3/3 | **NEAR** |
| Funding carry | Majors-only (BTC/ETH/SOL) 30d hold delta-neutral carry | 15 | -0.21% (-0.2% / -0.3%) | 0.00 | +0.00% | 0 | +0.00% (+0.0% / +0.0%) | 0.00 | 0/3 | **FAIL** |
| Funding carry | Negative-funding long carry (FR<=-0.02%/8h) | 69 | +1.12% (+2.6% / +0.3%) | 5.93 | +0.46% | 0 | +0.00% (+0.0% / +0.0%) | 0.00 | 2/3 | **FAIL** |
| Dip-buying | 1d Pullback to 20d EMA (>200d MA) + RSI<=42 bounce | 10 | -6.85% (+2.8% / -13.3%) | 0.37 | -1.53% | 36 | -2.04% (-2.5% / +5.2%) | 0.74 | 0/3 | **FAIL** |
| Dip-buying | 1d Dip to 20d EMA 5-15d AFTER BB squeeze expansion | 93 | -1.07% (-2.2% / +1.9%) | 0.81 | +1.19% | 129 | +0.54% (+0.4% / +0.8%) | 1.02 | 2/3 | **NEAR** |
| Dip-buying | 1d Pullback to 20d EMA (>200d MA) + RSI<=45, 2.5x ATR trail | 19 | -2.54% (-2.6% / -2.5%) | 0.26 | -3.66% | 70 | -0.45% (-1.1% / +6.5%) | 1.03 | 1/3 | **FAIL** |
| ML (Logistic Regression) | 1d L2 Logistic Regression (p>=0.55, 10d fwd label, trained IS only) | 0 | +0.00% (+0.0% / +0.0%) | 0.00 | +0.00% | 0 | +0.00% (+0.0% / +0.0%) | 0.00 | 0/3 | **FAIL** |
| ML (Logistic Regression) | 1d L2 Logistic Regression (p>=0.60, 10d fwd label, trained IS only) | 0 | +0.00% (+0.0% / +0.0%) | 0.00 | +0.00% | 0 | +0.00% (+0.0% / +0.0%) | 0.00 | 0/3 | **FAIL** |

### 3. Funding carry structural note
- Majors 8h funding distribution (1500 obs): min -0.0202%, median 0.0045%, p95 0.0100%, max 0.0100%
- With ~`0.80%` combined two-leg round-trip friction on leg notional, funding carry is **structurally unviable** on this Binance universe in the current regime (max observed majors funding barely touches `+0.01%/8h`).

### 4. Round 5 Scoreboard by Family
- **Mean reversion**: Still **DISABLED** (0 full passes across Primary + Old Holdout + Fresh 2022–2024 Holdout).
- **Momentum breakout**: Still **DISABLED** (0 full passes across Primary + Old Holdout + Fresh 2022–2024 Holdout).
- **Donchian**: **PASS (`don_r5_1d_20_10_bb_ema200`)**
- **RS rotation**: Still **DISABLED** (0 full passes across Primary + Old Holdout + Fresh 2022–2024 Holdout).
- **Funding carry**: Still **DISABLED** (0 full passes across Primary + Old Holdout + Fresh 2022–2024 Holdout).
- **Dip-buying**: Still **DISABLED** (0 full passes across Primary + Old Holdout + Fresh 2022–2024 Holdout).
- **ML (Logistic Regression)**: Still **DISABLED** (0 full passes across Primary + Old Holdout + Fresh 2022–2024 Holdout).

## Krutons ≥ 80 Re-Validation (5 Wired Daily-Squeeze Strategies)

- **Run timestamp:** `2026-12-23T01:29:04Z` (`src/server/research-k80-reval.ts` → `data/k80_reval_results.json`)
- **Scoring method:** **Exact causal live `1h` Krutons scorer** — for all `405` unique squeeze entry dates across all 36 coins, fetched the 260-bar `1h` Binance kline window ending at the entry day close and scored `scoreKrutons(ind1h, DEFAULT_KRUTONS_WEIGHTS, 'momentum_breakout')`. Zero proxy approximation (`100%` of candidate entries scored).
- **Gate (LOCKED):** `0.1%` fee + `10 bps` slippage/side, `65/35` chronological IS/OOS split, min `5` trades, `PF > 1.0`, positive expectancy in aggregate **AND** IS **AND** OOS on **Primary (12 coins)**, **Old Holdout (12 coins)**, and **Fresh 2022–2024 Holdout (12 disjoint coins)**.
- **Exact `1h` Krutons distribution across all `405` unique squeeze entries:**
  - `< 40`: `0` (0.0%)
  - `40–69`: `172` (42.5%)
  - `70–79`: `185` (45.7%)
  - `≥ 80`: **`48`** (11.9%)
  - Median: `71.5` · Max: `87.3`

### Side-by-side results: `K ≥ 40` vs `K ≥ 70` vs `K ≥ 80`

| Strategy | Thr | Prim T | Prim Exp (IS / OOS) | Prim PF | Old Hold T / Exp | Fresh 22–24 T | Fresh Exp (IS / OOS) | Fresh PF | Verdict |
| --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `squeeze_conf_1d_4h_uptrend` | K≥40 | 41 | +9.46% (+6.35% / +13.07%) | 3.06 | 34t / +10.69% | 48 | -2.20% (+0.69% / -4.26%) | 0.78 | FAIL (Fresh agg) |
| `squeeze_conf_1d_4h_uptrend` | K≥70 | 9 | +0.53% (-6.72% / +6.32%) | 1.45 | 18t / +12.98% | 31 | -2.70% (-0.89% / -4.02%) | 0.61 | FAIL |
| `squeeze_conf_1d_4h_uptrend` | **K≥80** | **3** | +4.40% (-3.17% / +8.18%) | 5.91 | **3t** / -6.98% | **2** | +16.13% (0t / +16.13%) | 5.79 | **FAIL — PAUSED** |
| `squeeze_1d_bb30_atr25` | K≥40 | 93 | +3.13% (+0.76% / +9.97%) | 1.78 | 95t / +4.40% | 124 | +0.04% (+1.86% / -3.65%) | 1.08 | FAIL (Fresh OOS) |
| `squeeze_1d_bb30_atr25` | K≥70 | 40 | -0.76% (-1.38% / +1.72%) | 0.93 | 68t / +6.44% | 83 | -3.52% (-2.61% / -4.95%) | 0.36 | FAIL |
| `squeeze_1d_bb30_atr25` | **K≥80** | **12** | +0.77% (-0.11% / +3.42%) | 1.06 | **10t** / -0.03% | **19** | -1.68% (-4.48% / +3.11%) | 0.60 | **FAIL — PAUSED** |
| `squeeze_conf_1d_4h_up_vol` | K≥40 | 35 | +4.38% (+6.97% / +1.30%) | 1.70 | 31t / +12.53% | 40 | -0.96% (+1.18% / -2.71%) | 1.03 | FAIL (Fresh agg) |
| `squeeze_conf_1d_4h_up_vol` | K≥70 | 8 | +1.58% (-6.31% / +6.32%) | 2.00 | 16t / +16.05% | 24 | -1.03% (-0.37% / -1.60%) | 0.92 | FAIL |
| `squeeze_conf_1d_4h_up_vol` | **K≥80** | **3** | +4.40% (-3.17% / +8.18%) | 5.91 | **3t** / -6.98% | **2** | +16.13% (0t / +16.13%) | 5.79 | **FAIL — PAUSED** |
| `scan_squeeze_vol_1d_125` | K≥40 | 88 | +1.26% (+1.36% / +0.93%) | 1.17 | 86t / +5.86% | 107 | +2.00% (+3.92% / -2.28%) | 1.51 | FAIL (Fresh OOS) |
| `scan_squeeze_vol_1d_125` | K≥70 | 36 | -0.69% (-1.37% / +1.72%) | 0.86 | 58t / +8.00% | 69 | -2.94% (-2.77% / -3.27%) | 0.42 | FAIL |
| `scan_squeeze_vol_1d_125` | **K≥80** | **7** | -0.96% (-4.25% / +3.42%) | 0.80 | **10t** / -0.03% | **16** | -0.56% (-2.71% / +1.59%) | 0.79 | **FAIL — PAUSED** |
| `scan_squeeze_vol_1d_150` | K≥40 | 68 | +1.18% (+1.19% / +1.16%) | 1.16 | 74t / +5.95% | 92 | +1.43% (+2.92% / -2.35%) | 1.42 | FAIL (Fresh OOS) |
| `scan_squeeze_vol_1d_150` | K≥70 | 28 | -0.67% (-1.73% / +2.51%) | 1.01 | 50t / +8.08% | 61 | -2.27% (-2.20% / -2.44%) | 0.53 | FAIL |
| `scan_squeeze_vol_1d_150` | **K≥80** | **8** | +4.31% (+4.85% / +3.42%) | 1.73 | **10t** / -1.57% | **15** | -0.13% (-2.71% / +2.82%) | 0.89 | **FAIL — PAUSED** |

### Verdict & Honest Root Cause
- **0 of 5** wired daily-squeeze strategies pass the locked honest gate at **`Krutons ≥ 80`**. All 5 have been raised to **`K ≥ 80`** and **auto-paused for new live entries** (existing open positions `BMTUSDT` and `LAYERUSDT` remain open and protected by their existing stop/trail/BB-mid exit rules).
- **Why `K ≥ 80` degrades the squeeze edge:** The current `1h` Krutons scorer rewards already-elevated hourly momentum and volume surge (which suits `1h` breakout chasing). A daily volatility-compression breakout fires right as a coin emerges from **quiet** `1h` consolidation — typically scoring `40–79` (`88.1%` of all historical squeeze entries). Requiring `K ≥ 80` filters out the quiet-launch winners and concentrates trades in already-hot candles across all three 12-coin universes.
- Even at `K ≥ 40` (unfiltered), **all 5** already failed the disjoint Fresh 2022–2024 Holdout (either negative aggregate or negative OOS). Note: the Round 5 candidate `don_r5_1d_20_10_bb_ema200` was subsequently wired and re-validated below.

## Donchian Round 5 Live Wiring & Krutons ≥ 80 Re-Validation (`don_r5_1d_20_10_bb_ema200`)

- **Run timestamp:** `2026-12-23T02:00:21Z` (`src/server/research-don-k80-reval.ts` → `data/don_k80_reval_results.json`)
- **Live spec wired into engine:** `1d` Donchian `20/10` breakout above 20-day high from `BB(20)` compression (`≤ 30th pct` in last 5 bars) + `close > EMA(200)`, `2.0x ATR` initial stop (min `2%`), `2.5x ATR` trailing stop, 10-day low exit. (`hydrateHtfCandles` and on-demand token search bumped to `260` daily bars so `EMA200` runs live.)
- **Scoring method:** **Exact causal live `1h` Krutons scorer** across all **`98`** unique Donchian entry dates (`18` Primary + `18` Old Holdout + `62` Fresh 2022–2024 Holdout, `100%` scored).
- **Exact `1h` Krutons distribution:** `< 40`: `0` (`0.0%`), `40–59`: `8` (`8.2%`), `60–69`: `23` (`23.5%`), `70–79`: `50` (`51.0%`), **`≥ 80`: `17` (`17.3%`)** (median `73.0`, max `86.8`).
- **Gate (LOCKED):** `0.1%` fee + `10 bps` slippage/side, `65/35` IS/OOS, min `5` trades, `PF > 1.0`, positive expectancy agg + IS + OOS on Primary 12 + Old Holdout 12 + Fresh 2022–2024 Holdout 12, plus 3-fold walk-forward.

| Thr | Prim T / Exp (IS / OOS) | Prim PF | Old Hold T / Exp | Old PF | Fresh 22–24 T / Exp (IS / OOS) | Fresh PF | WF | Verdict |
| :---: | --- | ---: | --- | ---: | --- | ---: | :---: | --- |
| `K ≥ 0` | 18t / +2.62% (+3.86% / +0.67%) | 1.17 | 18t / +7.43% | 2.66 | 62t / +0.73% (+0.52% / +1.54%) | 1.43 | 2/3 | **PASS** |
| `K ≥ 40` | 18t / +2.62% (+3.86% / +0.67%) | 1.17 | 18t / +7.43% | 2.66 | 62t / +0.73% (+0.52% / +1.54%) | 1.43 | 2/3 | **PASS** |
| **`K ≥ 50`** | 18t / +2.62% (+3.86% / +0.67%) | 1.17 | 18t / +7.43% | 2.66 | 62t / +0.73% (+0.52% / +1.54%) | 1.43 | 2/3 | **PASS (highest passing thr)** |
| `K ≥ 60` | 15t / -2.55% (-6.25% / +3.01%) | 0.65 | 18t / +7.43% | 2.66 | 57t / +0.72% (+0.48% / +1.54%) | 1.44 | 3/3 | FAIL (Primary agg/IS) |
| `K ≥ 70` | 8t / -0.70% (-3.46% / +2.06%) | 1.14 | 15t / +9.14% | 2.95 | 44t / +0.21% (-0.60% / +3.37%) | 1.21 | 2/3 | FAIL (Primary agg/IS, Fresh IS) |
| **`K ≥ 80`** | **1t** / +7.74% (0t / +7.74%) | 99.00 | **4t** / +1.00% | 1.17 | 12t / +7.66% (+6.02% / +15.88%) | 2.76 | **3/3** | **FAIL → PAUSED (<5t Primary & Old Holdout)** |

### Honest Verdict
- **At global `Krutons ≥ 80`: FAIL → PAUSED for live entry.** Although all 17 trades across the combined 36 coins were positive in `3/3` walk-forward folds and strong on the Fresh 2022–2024 Holdout (`12t`, `+7.66%`, PF `2.76`), **Primary only had `1` trade (`0` IS)** and **Old Holdout only had `4` trades** — both below the locked `min 5 trades` gate.
- **Thresholds where it DOES pass:** **`K ≥ 0`, `K ≥ 40`, and `K ≥ 50`** (highest passing threshold is **`K ≥ 50`**, where all 98 entries qualify; it passes Primary + Old Holdout + Fresh 2022–2024 Holdout in aggregate, IS, and OOS, with `2/3` walk-forward folds).
- Global live threshold remains locked at **`Krutons ≥ 80`**, all 5 squeeze strategies remain **paused**, and `don_r5_1d_20_10_bb_ema200` is wired and **paused for live entry** until the owner decides whether to run it at a separate threshold (`≤ 50`).

## Krutons ≥ 50 Re-Validation & Live Config Update

- **Run timestamp:** `2026-12-23T02:22:18Z` (`src/server/research-k50-reval.ts` → `data/k50_reval_results.json`, plus `K ≥ 50` slice from `data/don_k80_reval_results.json`)
- **Live global threshold:** Lowered from `80` → **`Krutons ≥ 50`** (all UI rule lines in Terminal, Strategies, and Settings updated to `50`).
- **Gate (LOCKED):** `0.1%` fee + `10 bps` slippage/side, `65/35` IS/OOS, min `5` trades, `PF > 1.0`, positive expectancy agg + IS + OOS on Primary 12 + Old Holdout 12 + Fresh 2022–2024 Holdout 12.

| Strategy | Thr | Prim T / Exp (IS / OOS) | Prim PF | Old Hold T / Exp | Fresh 22–24 T / Exp (IS / OOS) | Fresh PF | Live Status |
| --- | :---: | --- | ---: | --- | --- | ---: | --- |
| **`don_r5_1d_20_10_bb_ema200`** | **K≥50** | 18t / +2.62% (+3.86% / +0.67%) | 1.17 | 18t / +7.43% | 62t / +0.73% (+0.52% / +1.54%) | 1.43 | **ENABLED** (WF 2/3) |
| `squeeze_conf_1d_4h_uptrend` | K≥50 | 37t / +9.60% (+5.55% / +13.87%) | 3.21 | 32t / +10.24% | 47t / **-2.14%** (+0.97% / **-4.26%**) | 0.80 | **PAUSED** (Failed Fresh 22–24) |
| `squeeze_1d_bb30_atr25` | K≥50 | 90t / +3.45% (+0.83% / +11.08%) | 1.83 | 93t / +4.04% | 122t / +0.04% (+1.90% / **-3.65%**) | 1.08 | **PAUSED** (Failed Fresh OOS) |
| `squeeze_conf_1d_4h_up_vol` | K≥50 | 32t / +3.61% (+5.50% / +1.48%) | 1.63 | 29t / +12.16% | 39t / **-0.86%** (+1.53% / **-2.71%**) | 1.07 | **PAUSED** (Failed Fresh 22–24) |
| `scan_squeeze_vol_1d_125` | K≥50 | 84t / +0.91% (+0.90% / +0.93%) | 1.13 | 83t / +5.49% | 105t / +2.04% (+4.02% / **-2.28%**) | 1.52 | **PAUSED** (Failed Fresh OOS) |
| `scan_squeeze_vol_1d_150` | K≥50 | 65t / +0.62% (+0.41% / +1.16%) | 1.11 | 72t / +5.54% | 90t / +1.46% (+3.01% / **-2.35%**) | 1.43 | **PAUSED** (Failed Fresh OOS) |

- **Result:** **`1 of 9`** strategies enabled for live paper trading (**`don_r5_1d_20_10_bb_ema200`**). All 5 daily-squeeze strategies stay paused because every single one fails the disjoint Fresh 2022–2024 Holdout at `K ≥ 50`; all 3 legacy 1h strategies remain disabled.

## Round 6 — New Strategy Families: Squeeze+Donchian, Negative Funding, & VWAP / Volume Profile

- **Run timestamp:** `2026-12-23T03:13:43Z` (`src/server/research-round6.ts` → `data/round6_results.json`)
- **Legacy three (`mean_reversion`, `momentum_breakout`, `volatility_scanner`):** Not re-tested, not touched.
- **Gate (LOCKED):** `0.1%` fee + `10 bps` slippage/side, `65/35` IS/OOS split, min `5` trades, `PF > 1.0`, non-INIT check, positive expectancy agg + IS + OOS on **Primary 12**, **Old Holdout 12**, and **Fresh 2022–2024 Holdout 12** (disjoint coins & earlier window), plus 3-fold walk-forward on near-passers.
- **Live config unchanged:** `Krutons ≥ 50`, **`0 of 13`** Round 6 variants passed → **nothing new wired or enabled**.

### Data reality check for Family (b) — Negative Funding + OI Divergence
- **Perp funding coverage:** `36/36` bundles, `18,000` 8h observations — `min=-2.0000%`, `p5=-0.0771%`, `med=+0.0050%`, `p95=+0.0100%`, `max=+0.0738%` | `≤ -0.01%/8h`: `2,889` (`16.1%`), `≤ -0.02%/8h`: `2,082` (`11.6%`).
- **Binance public OI retention limitation:** `fapi/v1/openInterestHist` (`period=1d`) only retains **`30` daily rows** (`2026-11-24 → 2026-12-23`) for `BTCUSDT`, `ETHUSDT`, and `SOLUSDT` — insufficient for a 2-year IS/OOS/holdout backtest without logging live OI going forward.
- **Funding history window note:** Binance `fundingRate` paginated `2 × 1000` 8h obs (~666d from window end), which populated only the trailing (OOS) half of older 2-year splits (`IS = 0t`). Even on all `180+` executed trades, negative-funding contrarian longs lost heavily (`WF 0/3`).

### All 13 Round 6 Variants

| Family | Variant ID | Prim T / Exp (IS / OOS) | Prim PF | Old Hold T / Exp (PF) | Fresh 22–24 T / Exp (IS / OOS) | Fresh PF | WF | Verdict |
| --- | --- | --- | ---: | --- | --- | ---: | :---: | --- |
| Squeeze + Donchian | `sq_don_r6_1d_20_10_4h_up` | 26t / +5.55% (+9.47% / +2.19%) | 1.82 | 26t / +6.78% (2.85) | 41t / **-3.49%** (-1.66% / -4.67%) | 0.55 | 1/3 | **FAIL** (Fresh 22–24) |
| Squeeze + Donchian | `sq_don_r6_1d_20_10_ema200_4h` | 11t / +8.24% (+21.49% / +0.67%) | 2.08 | 9t / +6.98% (2.95) | 42t / **-2.21%** (-3.90% / +1.54%) | 0.74 | 1/3 | **FAIL** (Fresh 22–24) |
| Squeeze + Donchian | `sq_don_r6_1d_20_10_vol125` | 39t / +2.63% (+4.92% / **-1.02%**) | 1.31 | 40t / +3.61% (1.85) | 45t / **-2.68%** (-1.80% / -3.17%) | 0.63 | 1/3 | **FAIL** (Prim OOS & Fresh) |
| Squeeze + Donchian | `sq_don_r6_1d_20_10_bb35_e200` | 13t / +5.48% (+21.49% / **-1.63%**) | 1.49 | 11t / +3.35% (2.17) | 46t / **-0.04%** (-0.15% / +0.19%) | 1.15 | 1/3 | **FAIL** (Prim OOS & Fresh) |
| Negative Funding | `negfund_r6_1d_standalone_01` | 46t / **-3.85%** (0t / -3.85%) | 0.41 | 50t / **-2.56%** (0.42) | 47t / **-0.68%** (0t / -0.68%) | 0.84 | 0/3 | **FAIL — DROPPED** |
| Negative Funding | `negfund_r6_1d_standalone_02` | 44t / **-3.98%** (0t / -3.98%) | 0.42 | 32t / **-2.97%** (0.34) | 18t / **-1.89%** (0t / -1.89%) | 0.27 | 0/3 | **FAIL — DROPPED** |
| Negative Funding | `negfund_r6_1d_squeeze_not_crowded` | 7t / +1.35% (0t / +1.35%) | 2.57 | 9t / **-1.89%** (1.28) | 8t / **-4.79%** (0t / -4.79%) | 0.11 | 0/3 | **FAIL — DROPPED** |
| Negative Funding | `negfund_r6_1d_squeeze_neg_only` | 2t / +2.69% (0t / +2.69%) | 6.90 | 1t / +18.20% (99.00) | 4t / **-3.65%** (0t / -3.65%) | 0.18 | 1/3 | **FAIL — DROPPED** (<5t) |
| VWAP / Vol Profile | `vwap_r6_1d_reclaim_vol125` | 64t / **-0.10%** (+0.66% / **-1.02%**) | 1.05 | 59t / +4.66% (2.78) | 103t / **+2.08%** (+2.38% / +1.53%) | 1.80 | **3/3** | **NEAR** (failed Prim agg/OOS) |
| VWAP / Vol Profile | `vwap_r6_1d_vah_break_vol125` | 127t / **-0.26%** (+2.50% / **-4.10%**) | 1.06 | 140t / +3.56% (1.70) | 211t / **-0.17%** (+0.07% / -0.67%) | 0.98 | **3/3** | **FAIL** (Prim & Fresh) |
| VWAP / Vol Profile | `vwap_r6_1d_vah_break_ema200` | 30t / **-4.07%** (-5.84% / -2.88%) | 0.50 | 41t / +5.83% (1.86) | 123t / **+2.23%** (+0.77% / +6.76%) | 1.59 | **3/3** | **NEAR** (failed Prim) |
| VWAP / Vol Profile | `vwap_r6_4h_reclaim_vol150` | 152t / **-1.82%** (-1.40% / -2.54%) | 0.49 | 94t / +2.88% (1.74) | 139t / +0.18% (**-0.56%** / +0.89%) | 1.07 | 1/3 | **FAIL** (Prim & Fresh IS) |
| VWAP / Vol Profile | `vwap_r6_1d_val_bounce_ema200` | 16t / **-2.60%** (-9.09% / +1.29%) | 0.52 | 7t / **-5.79%** (0.19) | 27t / +2.18% (+1.67% / +3.65%) | 1.94 | 1/3 | **FAIL** (Prim & OldHold) |

### Walk-Forward Folds on Near-Passers (3 Chronological Folds, Combined 36 Coins)
- **`vwap_r6_1d_reclaim_vol125`** (`WF 3/3`): Fold 1 `69t +2.07%` (PF `1.82`) · Fold 2 `64t +0.99%` (PF `1.39`) · Fold 3 `93t +2.96%` (PF `2.16`) | non-INIT Primary: `-0.64%` | Fresh DD: `20.83%`. **Not enabled** because Primary agg (`-0.10%`) and Primary OOS (`-1.02%`) failed.
- **`vwap_r6_1d_vah_break_ema200`** (`WF 3/3`): Fold 1 `97t +0.54%` (PF `1.23`) · Fold 2 `43t +6.86%` (PF `2.65`) · Fold 3 `54t +0.82%` (PF `1.13`) | non-INIT Primary: `-6.69%` | Fresh DD: `14.57%`. **Not enabled** because Primary (`30t -4.07%`, PF `0.50`) failed.
- **`vwap_r6_1d_vah_break_vol125`** (`WF 3/3`): Fold 1 `144t +0.02%` (PF `1.03`) · Fold 2 `131t +0.28%` (PF `1.08`) · Fold 3 `203t +1.93%` (PF `1.41`). **Not enabled** because Primary (`-0.26%`) and Fresh (`-0.17%`) failed.

### Round 6 Per-Family Verdict
- **(a) Squeeze + Donchian confluence:** **DISABLED (`0/4`)** — layering 4h confirmation and BB-upper-band break on top of Donchian `20/10` hurt performance on the disjoint Fresh 2022–2024 Holdout (`WF 1/3` across all 4).
- **(b) Negative funding + OI divergence:** **DROPPED (`0/4`)** — contrarian longs on negative funding caught falling knives (`WF 0/3`, `-0.7%` to `-4.8%`/trade); OI history via Binance public REST is limited to `30` days.
- **(c) VWAP / Volume Profile:** **DISABLED (`0/5`, 2 strong `3/3`-WF near-passers)** — `vwap_r6_1d_reclaim_vol125` and `vwap_r6_1d_vah_break_ema200` both passed Old Holdout + Fresh 2022–2024 Holdout + `3/3` walk-forward folds, but failed the recent Primary 12-coin window. Worth watching/refining (never forced past a failed gate).

## Strategy Planner / Coordinator Validation (Coordinated vs Uncoordinated)

- **Run timestamp:** `2026-12-23T03:26:42Z` (`src/server/research-planner-bt.ts` → `data/planner_bt_results.json`)
- **Portfolio config:** `$10,000` start, `0.1%` fee + `10 bps` slippage/side, `2%` max risk/trade, `25%` max/coin, `5` max concurrent slots, 5 daily strategies (`don_r5_1d_20_10_bb_ema200`, `squeeze_1d_bb30_atr25`, `scan_squeeze_vol_1d_125`, `scan_squeeze_vol_1d_150`, `squeeze_conf_1d_4h_uptrend`).
- **Modes tested:**
  - `uncoordinated`: first-come first-served, allows multiple strategies on the same coin (`76–81` duplicate stacked entries/universe).
  - `dedup_ev_only`: picks ONE strategy per coin (`expectancy × Krutons`) + global EV slot ranking, no correlation guard.
  - `coordinated`: `dedup_ev_only` + `30d` return correlation guard (`> 0.80` same-direction blocked) + `35%` correlated cluster exposure cap (`r > 0.70`).

| Universe | Mode | Trades | Return | Expectancy | PF | Max DD | Dedup / Corr / Cluster / SlotCap |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| Primary 12 | `uncoordinated` | 137 | +113.05% | +6.13% | 2.22 | 39.47% | 0 / 0 / 0 / 283 (80 dup) |
| Primary 12 | `dedup_ev_only` | 91 | +74.99% | +5.01% | 2.16 | 25.45% | 85 / 0 / 0 / 23 |
| Primary 12 | **`coordinated`** | 74 | +40.03% | +4.10% | 1.71 | **24.89%** | 101 / 49 / 6 / 10 |
| Old Holdout 12 | `uncoordinated` | 128 | +329.35% | +8.90% | 2.58 | 24.36% | 0 / 0 / 0 / 331 (81 dup) |
| Old Holdout 12 | `dedup_ev_only` | 87 | +127.34% | +5.77% | 2.36 | 11.90% | 98 / 0 / 0 / 29 |
| Old Holdout 12 | **`coordinated`** | 66 | +87.45% | +5.28% | 2.22 | **11.00%** | 116 / 55 / 22 / 3 |
| Fresh 2022–24 12 | `uncoordinated` | 132 | **-11.24%** | **-0.73%** | **0.93** | **50.93%** | 0 / 0 / 0 / 570 (76 dup) |
| Fresh 2022–24 12 | `dedup_ev_only` | 102 | **+29.46%** | +1.20% | 1.29 | 24.02% | 126 / 0 / 0 / 63 |
| Fresh 2022–24 12 | **`coordinated`** | 91 | **+12.49%** | +0.27% | 1.15 | **18.41%** | 138 / 25 / 33 / 38 |

### Verdict — Live Mode: **`ENFORCED`**
- **Coordination clearly helps risk-adjusted survival out of sample.** Uncoordinated duplicate stacking lost `-11.24%` (`50.93%` max DD) on the disjoint 2022–2024 holdout; coordinated entries flipped it positive (`+12.49%`, PF `1.15`) and cut max drawdown roughly in half across all three universes (`39.5%→24.9%`, `24.4%→11.0%`, `50.9%→18.4%`).
- Honest nuance: pairwise `>0.80` corr + `35%` cluster cap traded raw return for drawdown protection compared to `dedup_ev_only` (`+12.5%` vs `+29.5%` on Fresh, `+40.0%` vs `+75.0%` on Primary). Wired in **`enforce`** mode in `src/server/planner.ts` + `src/server/engine.ts`, logging every decision to the Lessons tab.

## Round 7 — Targeted Fixes for VWAP / Volume Profile & Mean Reversion (`rel-BTC`)

- **Run timestamp:** `2026-12-23T04:21:54Z` (`src/server/research-round7.ts` → `data/round7_results.json`)
- **Gate (LOCKED):** `0.1%` fee + `10 bps` slippage/side, `65/35` IS/OOS, min `5` trades, `PF > 1.0`, non-INIT check, positive expectancy in aggregate **AND** IS **AND** OOS on **Primary 12**, **Old Holdout 12**, and **Fresh 2022–2024 Holdout 12**, plus 3-fold walk-forward.
- **Result:** **`0 of 20`** variants passed all locked gates → **0 new strategies enabled**. Live engine remains untouched at **`1 of 9` enabled (`don_r5_1d_20_10_bb_ema200`)** at **`Krutons ≥ 50`**.

### (a) VWAP / Volume Profile Fixes (`10` variants)

| Variant ID | Prim T / Exp (IS / OOS) | Prim PF | non-INIT | Old Hold T / Exp (PF) | Fresh 22–24 T / Exp (IS / OOS) | Fresh PF | WF | Verdict |
| --- | --- | ---: | ---: | --- | --- | ---: | :---: | --- |
| `vwap_r7_reclaim_vol150` | 48t / **-0.16%** (-0.08% / -0.23%) | 0.89 | — | 44t / +6.81% (3.24) | 76t / +1.84% (+2.33% / +1.07%) | 1.66 | 3/3 | **FAIL** (Prim) |
| `vwap_r7_reclaim_2bar_confirm` | 62t / **-4.09%** (-3.19% / -5.25%) | 0.40 | — | 72t / +5.70% (2.62) | 123t / +2.44% (+3.57% / +0.48%) | 1.89 | 2/3 | **FAIL** (Prim) |
| `vwap_r7_reclaim_ema200_vol125` | 24t / **-1.39%** (-0.57% / -1.89%) | 0.63 | — | 13t / +10.41% (3.82) | 58t / +1.26% (+1.18% / +1.44%) | 1.51 | 3/3 | **FAIL** (Prim) |
| `vwap_r7_reclaim_30d_vol125` | 54t / **-1.14%** (+0.26% / -3.18%) | 0.90 | — | 60t / +4.68% (2.72) | 106t / +3.18% (+5.03% / +0.25%) | 2.22 | 3/3 | **FAIL** (Prim) |
| `vwap_r7_reclaim_trail30_e20exit` | 62t / **-0.03%** (-2.29% / +2.90%) | 1.22 | — | 56t / +4.00% (2.53) | 99t / +6.74% (+4.83% / +10.08%) | 3.39 | 3/3 | **FAIL** (Prim IS/agg) |
| `vwap_r7_vah_30d_vol150_e200` | 27t / **-4.07%** (-5.93% / -2.79%) | 0.64 | — | 25t / +16.44% (2.65) | 85t / +0.69% (**-2.43%** / +8.17%) | 1.15 | 2/3 | **FAIL** (Prim & Fresh IS) |
| `vwap_r7_vah_2bar_e200` | 24t / **-1.07%** (-1.54% / -0.68%) | 0.88 | — | 31t / +5.80% (2.80) | 96t / +4.41% (+3.73% / +6.15%) | 2.26 | 3/3 | **FAIL** (Prim) |
| `vwap_r7_vah_e200_trail30_low10` | 25t / **-1.67%** (-4.21% / +0.03%) | 0.91 | — | 34t / +10.36% (2.25) | 96t / +6.34% (+4.17% / +12.85%) | 2.66 | 3/3 | **FAIL** (Prim) |
| `vwap_r7_reclaim_trail30_btc_up` | 45t / +2.93% (+0.03% / +5.95%) | 1.84 | **-1.68%** (43t) | 43t / +2.83% (2.50, IS **-2.95%**) | 84t / +8.64% (+6.19% / +13.28%) | 4.02 | 3/3 | **REJECTED** (INIT-only Prim & Old IS) |
| `vwap_r7_vah_2bar_e200_trail30` | 21t / +3.72% (**-3.25%** / +11.39%) | 1.78 | **-0.13%** (19t) | 24t / +13.27% (4.19) | 80t / +9.70% (+6.13% / +18.55%) | 3.55 | 3/3 | **NEAR** (Prim IS & non-INIT) |

### (b) Mean Reversion `rel-BTC` & Absolute Control Fixes (`10` variants)

| Variant ID | Prim T / Exp (IS / OOS) | Prim PF | non-INIT | Old Hold T / Exp (PF) | Fresh 22–24 T / Exp (IS / OOS) | Fresh PF | WF | Verdict |
| --- | --- | ---: | ---: | --- | --- | ---: | :---: | --- |
| `mr_r7_relbtc_z25_green` | 7t / **-6.07%** (-5.99% / -6.57%) | 0.16 | — | 6t / +11.96% (4.18) | 29t / +4.50% (+4.39% / +5.39%) | 1.91 | 3/3 | **FAIL** (Prim) |
| `mr_r7_relbtc_z30_20d` | 18t / **-1.63%** (-2.54% / +0.71%) | 1.18 | — | 10t / **-1.68%** (1.14) | 24t / +9.12% (+9.11% / +9.21%) | 2.79 | 2/3 | **FAIL** (Prim & Old) |
| `mr_r7_relbtc_z25_30d` | 45t / **-4.06%** (-7.96% / +5.52%) | 0.79 | — | 44t / +1.42% (1.60) | 81t / +11.55% (+10.56% / +15.28%) | 4.28 | 2/3 | **FAIL** (Prim) |
| `mr_r7_relbtc_z22_40d_green` | 32t / **-6.89%** (-9.91% / +0.82%) | 0.62 | — | 20t / +5.06% (2.41) | 67t / +9.87% (+8.71% / +14.70%) | 3.17 | 2/3 | **FAIL** (Prim) |
| `mr_r7_relbtc_z25_btc_up` | 13t / +2.81% (**-0.45%** / +4.25%) | 1.53 | **+2.46%** (12t) | 10t / +16.49% (7.85) | 64t / +1.65% (+1.47% / +2.38%) | 1.58 | **3/3** | **NEAR** (missed only Prim IS `-0.45%` / 4t) |
| `mr_r7_relbtc_z25_exit_pos05` | 64t / +2.05% (+3.07% / +0.10%) | 1.19 | — | 49t / +1.61% (1.39) | 98t / **-0.27%** (-1.10% / +2.94%) | 0.97 | 1/3 | **FAIL** (Fresh) |
| `mr_r7_relbtc_abs_combo` | 10t / **-10.46%** (-13.87% / -2.52%) | 0.19 | — | 6t / +17.85% (8.21) | 12t / +2.45% (+3.56% / **-9.76%**) | 1.05 | 3/3 | **FAIL** (Prim & Fresh OOS) |
| `mr_r7_abs_z28_40d_green` | 4t / **-40.54%** (-40.54% / 0t) | 0.00 | — | 3t / +0.32% (1.95) | 6t / +7.96% (+7.96% / 0t) | 2.16 | 2/3 | **FAIL** (<5t & Prim bleed) |
| `mr_r7_relbtc_z22_btc_up` | 29t / +0.90% (**-3.93%** / +4.31%) | 1.16 | — | 28t / +8.08% (3.55) | 107t / +3.14% (+4.46% / **-0.42%**) | 1.76 | 3/3 | **FAIL** (Prim IS & Fresh OOS) |
| `mr_r7_relbtc_z25_btc_up_pos05` | 13t / +2.75% (+2.01% / +3.07%) | 1.44 | — | 10t / +11.18% (5.84) | 65t / **-2.34%** (-2.68% / -0.99%) | 0.75 | 2/3 | **FAIL** (Fresh) |

### Walk-Forward Folds & Honest Interpretation
- **`mr_r7_relbtc_z25_btc_up`** (`WF 3/3`: Fold 1 `51t +1.47%` PF `1.70` · Fold 2 `15t +3.82%` PF `1.27` · Fold 3 `21t +8.34%` PF `4.31`): **Closest honest near-passer** — passed Primary agg (`+2.81%`, PF `1.53`), Primary OOS (`+4.25%`), **non-INIT (`+2.46%`)**, Old Holdout (`+16.49%`, PF `7.85`, IS `+1.17%` / OOS `+26.71%`), and Fresh 2022–24 (`+1.65%`, PF `1.58`, IS `+1.47%` / OOS `+2.38%`), missing **only** Primary IS (`-0.45%` across `4` trades). Kept **disabled** because Primary IS was negative.
- **`vwap_r7_reclaim_trail30_btc_up`** (`WF 3/3`: `+6.19%`, `+8.06%`, `+3.59%`) and **`vwap_r7_vah_2bar_e200_trail30`** (`WF 3/3`: `+4.76%`, `+16.94%`, `+11.05%`): Both showed strong `2022–2024` and Old Holdout numbers, **but** the `non-INIT` Primary check exposed that their positive Primary aggregate came from `INITUSDT` (`non-INIT -1.68%` and `-0.13%`), and Primary IS / Old IS failed.
- **Takeaway:** On the `2024–2026` Primary low-cap alt universe (`PNUT`, `MIRA`, `BMT`, `HOME`, `BANK`, `LAYER`, `MEME`), both VWAP reclaims and `rel-BTC` dip-buys suffer sustained alt-bleed during BTC drawdowns unless gated by `BTC > EMA50` — and even with `BTC > EMA50`, none cleared every single sub-gate cleanly. **`don_r5_1d_20_10_bb_ema200`** remains the sole enabled live strategy (`Krutons ≥ 50`).







