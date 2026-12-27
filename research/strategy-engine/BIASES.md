# Backtest biases and how the IPFX backtester deals with them

Plan written 27 December 2026. "Remove" means the engine makes the bias impossible. "Measure" means it cannot be removed, so
the report states it with a number. "Disclose" means it can only be said plainly.

## Seeing the future

| Bias | What goes wrong | What we do | |
|---|---|---|---|
| Look-ahead | A signal uses a price that was not known yet | Decide on a completed bar, fill on the next 1-minute open. Every run is repeated on history cut off at random points; a signal that changes fails the run | Remove |
| Unfinished higher timeframe | An H1 rule reads the close of a D1 bar still forming | Higher timeframes expose completed bars only | Remove |
| Repainting indicators | Centred or revised indicators look perfect | Only causal indicators from the IPFX chart library; submitted code is never executed | Remove |
| Clock errors | Sessions shift with time zones and summer time | All data in UTC; session rules name their zone (London, New York) and convert with the daylight-saving calendar | Remove |

## Flattering fills and costs

| Bias | What goes wrong | What we do | |
|---|---|---|---|
| Same-bar stop and target | The bar hides which came first; the target is assumed | Exits are walked on 1-minute bid and ask. If one minute touches both, the stop wins, and the report counts how often | Remove, measure |
| Mid-price fills | Buying and selling at one price | Buy at the ask, sell at the bid, using the recorded spread and never less than IPFX's own quoted spread | Remove |
| Free trading | No commission or slippage | IPFX commission per lot and slippage on market and stop fills; results repeated at 1.5x costs | Remove, measure |
| Free overnight holding | Financing is ignored | A fixed nightly charge on positions held past 17:00 New York, stated in the report (historical swap rates are not in the data) | Measure |
| Gaps | A stop filled at its level across a weekend gap | A gap through a stop fills at the open | Remove |
| Spread blow-outs | Rollover-hour spreads are ignored | They are in the bid/ask data and are paid | Remove |

## Data

| Bias | What goes wrong | What we do | |
|---|---|---|---|
| Bad ticks and holes | One wrong print makes a fortune | Every dataset is checked for impossible bars, duplicates, gaps and jumps; a fingerprint is printed so a result can be reproduced | Remove, measure |
| One source | A broker's prices differ from another's | The source is named; IPFX fills can differ | Disclose |
| Survivorship | Only instruments that survived get tested | Small for major FX pairs; stock indices are built from survivors | Disclose |
| Cherry-picked dates | The start date is moved until it looks good | Always the full history available (1-minute rules: the last 4 years, 5-minute: the last 8, fixed in advance); year-by-year results shown; no date choice on the form | Remove |

## Fooling ourselves (statistics)

| Bias | What goes wrong | What we do | |
|---|---|---|---|
| Parameter overfitting | Settings are tuned to the past | We test exactly the rules submitted and never optimise them. Neighbouring settings are run only to show whether the result is a lucky spike | Remove, measure |
| Multiple testing | Try enough variants and one looks great | Every variant from the same person is logged and charged: Deflated Sharpe Ratio (Bailey and Lopez de Prado 2014); t above 3 asked for (Harvey, Liu and Zhu 2016) | Measure |
| Instrument picking | Only the best market is reported | Every requested instrument is reported, plus the same fixed basket for everyone, best and worst alike | Remove |
| In-sample only | No unseen data | First 70% and last 30% shown apart. We cannot know what the trader had already looked at, so a forward test is always recommended | Measure, disclose |
| Small sample | 40 trades prove nothing | Confidence intervals by stationary bootstrap, Probabilistic Sharpe, minimum track record; below the threshold the verdict is "not enough evidence" | Measure |
| Lucky outliers | A few trades carry the result | Results without the best 5% of trades and without the best year | Measure |
| Sharpe inflation | Annualised from trades, or ignoring serial correlation | Daily returns including flat days, adjusted for autocorrelation (Lo 2002) | Remove |
| Hidden drawdown | Measured on closed trades only | Drawdown includes open losses on 1-minute prices | Remove |
| Edge decay | It worked years ago | The most recent two years are shown apart (McLean and Pontiff 2016) | Measure |

## Human judgement

| Bias | What goes wrong | What we do | |
|---|---|---|---|
| Interpretation | "Plain English" is read in the flattering way | Rules are translated before any price is seen, and the report prints exactly what was tested and every assumption. What cannot be expressed is refused, not guessed | Remove, disclose |
| Storytelling | Advice is invented to fit the results | Feedback comes from fixed thresholds on the numbers. Suggested filters are labelled as untested ideas and are never applied to the reported result | Remove |
| Hindsight in the idea itself | The trader built the rules knowing the past | No backtest can remove this | Disclose |

## How accuracy is checked

1. Hand-worked trades: entries, stops, targets, gaps and costs match to the pip.
2. Random entries must lose roughly the cost of trading. A profit there means a bug or a bias.
3. A planted edge must be found, and pure noise must be rejected.
4. The truncation test above runs on every submission.

## What was measured on the real data (27 December 2026)

- Random entries lost what the trades cost: -0.149R against a cost of 0.150R (H1), -0.227R against 0.227R (M15).
- The look-ahead check matched on 905,000 (H1) and 3.6 million (M15) compared values.
- FXCM has no files for some weeks, 14 in a row in 2026. They are filled from HistData bid prices and named in the report.
- HistData says its stamps are UTC-5 all year. They are not: they run an hour on in New York's summer up to 2018 and in
  Europe's from 2019. Corrected, the two sources agree to about 0.1 pip (up to 0.7 pip in 2012-2014).
- The index series from HistData still have holes longer than 4 days (GER40, UK100 and FRA40: 16 to 20 each). The report
  names the latest ones.
- Gold, silver, EUR/CAD and the indices ended at 13 November 2026 on the day of building. The weekly refresh picks up
  later months once the source publishes them.

## Sources

- Bailey, Borwein, Lopez de Prado and Zhu, *Pseudo-Mathematics and Financial Charlatanism* (2014), and *The Probability of Backtest Overfitting*
- Bailey and Lopez de Prado, *The Deflated Sharpe Ratio* (2014)
- Harvey, Liu and Zhu, *... and the Cross-Section of Expected Returns* (2016); Harvey and Liu, *Backtesting* (2015)
- Arnott, Harvey and Markowitz, [A Backtesting Protocol in the Era of Machine Learning](https://people.duke.edu/~charvey/Research/Published_Papers/P138_A_backtesting_protocol.pdf) (2019)
- White, *A Reality Check for Data Snooping* (2000); Sullivan, Timmermann and White (1999); Romano and Wolf (2005)
- Lo, *The Statistics of Sharpe Ratios* (2002); McLean and Pontiff (2016)
- Luo and others, *Seven Sins of Quantitative Investing* (2014), [summary](https://bookdown.org/palomar/portfoliooptimizationbook/8.2-seven-sins.html)
