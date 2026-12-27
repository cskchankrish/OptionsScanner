# Negation exit and close-and-flip (test branch, 17-Dec-2026)

Nothing here is on unless its env flag is `"true"`. With every flag off the webhook behaves exactly as on `main`.

## Why

A live 15m synergy alert is computed on futures values TradingView has not finalised; history later uses the final ones. Of 38 actionable live 15m alerts from 1 to 17 Dec, 6 are gone from history (basis differing by 4 to 12 points). Chan's rule: enter on the live signal, close at once if it is negated on final data, and replace the one-position block with close-and-flip on an opposite signal that passes every entry check and agrees with the option chain.

## Pieces

| Piece | Where | Flag |
|---|---|---|
| Negation watcher (Pine, separate indicator) | `strategy_dashboard_v4_3_4_negation_watcher_test.pine`, saved in TradingView as "SD Negation Watcher (test)" | its own alert must be created by Chan |
| `SIGNAL_NEGATED` handling | `api/tv-webhook.js` → `handleSignalNegated` | `SIGNAL_NEGATION_EXIT_ENABLED` |
| Close-and-flip | `api/tv-webhook.js` single-position block → `src/positionFlip.js` `evaluateFlip` | `SIGNAL_FLIP_ENABLED` |
| Telling the Algo to close | `FLOW_EXIT` (below) | `FLOW_EXIT_ENABLED`, optional `FLOW_EXIT_URL` |

### Watcher

Recomputes only the v4.3.2 synergy with the same inputs. On the first realtime tick of the bar after a synergy trigger it fetches the previous bar's final futures close, volume and OI and re-evaluates. If the synergy no longer holds it sends `{"grade":"SIGNAL_NEGATED","negates":"SYNERGY_BULL|SYNERGY_BEAR","dir","close","sigClose","basisLive","basisFinal","t"}`; `t` is the negated bar's close time in IST, the same format as the entry alert's `t`, which the webhook stores as `istTime`. Checked on NSE:NIFTY 15m: on every bar where final data exists the recheck equals the stored synergy. Traps are not re-checked.

### Flip rule (`evaluateFlip`)

- Same side as the open trade: blocked, as today.
- Opposite side: flips only if all hold, otherwise the trade stays and `fusedVerdict.flip = { action: "FLIP_REFUSED", reason }` is logged and added to the Telegram text:
  1. the new signal's fused decision is `EXECUTE_*` (every gate a fresh entry passes);
  2. option chain agrees: LONG needs ΔPCR ≥ 0.95 (`FLIP_LONG_MIN_DELTA_PCR`) and server futures quadrant not `SHORT_BUILDUP`; SHORT needs ΔPCR ≤ 1.05 (`FLIP_SHORT_MAX_DELTA_PCR`) and quadrant not `LONG_BUILDUP`; ΔPCR must be present;
  3. the open trade's order state is not `PENDING` or `UNKNOWN`;
  4. if the Algo holds the trade, `FLOW_EXIT_ENABLED` is on and the Algo answers `accepted`.
- Paper trade: lock released, `TRADE_EXIT` with `exitReason: "FLIP"` archived and sent to Telegram, then the normal atomic claim for the new trade.

### Negation exit

Closes the open trade only if `negates`, `dir` and `t` all match it. Paper: closed at the alert's `close` (`exitReason: "SIGNAL_NEGATED"`). Algo-held: `FLOW_EXIT`; if that is off or not accepted, Telegram "close manually" and the trade stays. With the flag off it only sends a Telegram note.

## FLOW_EXIT contract (nifty-algo must implement)

Same transport as `FLOW_ENTRY`: POST JSON, headers `X-Flow-Timestamp` and `X-Flow-Signature` = hex HMAC-SHA256 of `"<ts>.<body>"`.

```json
{ "v": 1, "type": "FLOW_EXIT", "id": "fx-<ms>-<tradeId>", "ts": 1797490000, "tradeId": "ft-…", "reason": "FLIP" | "SIGNAL_NEGATED", "refPrice": 25000 }
```

Answer as for entries: `{"status":"accepted"|"rejected"|"duplicate", "reason", "mode", "orderRef"}`. `accepted` means the Algo will square off the position of `tradeId` at market now. The Algo must reject an unknown `tradeId` and must treat a repeated `id` as `duplicate`.

Open points before turning `FLOW_EXIT_ENABLED` on:

1. After a flip the scanner has already released the old trade, so the Algo's later exit sync-back for the old `tradeId` gets 409 `TRADE_ID_MISMATCH` and its ₹ result is not recorded. Needs either a "closing trades" key on the scanner or the Algo reporting the result in the FLOW_EXIT answer.
2. The Algo's own exit timer and stop for the old trade must be cancelled when it accepts.
3. Deploy needs the VM, so not before about 21 to 22 Dec.
