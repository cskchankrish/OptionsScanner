/** The page that hands a trade to the reader's own broker (public/order.html, order.js). */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { age, kiteName, kiteOrder, label, limit, readTrade } from "../public/order.js";

const AT = "2027-01-04T09:44:10+05:30";
const RAW = { n: "ls", w: "o", t: AT, i: "ls270104094425350", e: "2027-01-05", m: 0, q: 65, l: [["B", 24950, "PE", 34.98], ["S", 25350, "PE", 158.69]] };
const hash = (d) => `#o=${Buffer.from(JSON.stringify(d)).toString("base64url")}`;
const trade = (d = {}) => readTrade(hash({ ...RAW, ...d }));

test("contract names are Zerodha's own, for a week and for a month", () => {
  const leg = { strike: 25300, opt: "CE" }; // from Zerodha's list of contracts, 1-Jan-2027
  assert.equal(kiteName(trade(), leg), "NIFTY2710525300CE");
  assert.equal(kiteName(trade({ e: "2027-01-25", m: 1 }), leg), "NIFTY27JAN25300CE");
  assert.equal(kiteName(trade({ e: "2027-02-02" }), leg), "NIFTY2720225300CE");
  assert.deepEqual(["2027-10-05", "2027-11-02", "2027-12-07"].map((e) => kiteName(trade({ e }), leg).slice(5, 10)), ["27O05", "27N02", "27D07"]);
  assert.equal(label(trade(), leg), "NIFTY 05 JAN 25300 CE");
});

test("the order screen gets one order a step, the buy first, with limits", () => {
  assert.deepEqual([0, 1].map((w) => kiteOrder(trade(), 2, w)).map((o) => [o.transaction_type, o.tradingsymbol, o.quantity, o.order_type, o.price, o.product, o.exchange, o.readonly]), [
    ["BUY", "NIFTY2710524950PE", 130, "LIMIT", 50, "NRML", "NFO", true], ["SELL", "NIFTY2710525350PE", 130, "LIMIT", 150.75, "NRML", "NFO", true]]);
  const c = trade({ w: "c", l: [["B", 25350, "PE", 100], ["S", 24950, "PE", 12]] });
  assert.deepEqual(c.legs.map((l) => limit(c, l)), [130, 0.05]); // these must fill
  for (const p of [0.05, 3.3, 49.95, 50.05, 158.69, 1234.5]) for (const side of ["B", "S"]) {
    const x = limit(trade(), { side, price: p });
    assert.ok(x >= 0.05 && Math.abs(x * 20 - Math.round(x * 20)) < 1e-6 && (side === "B" ? x > p : x < p || p === 0.05), `${side} ${p} → ${x}`);
  }
  assert.equal(limit(trade(), { side: "B", price: 0 }), 0);
});

test("anything odd in the address is no trade at all", () => {
  assert.ok(trade() && trade({ k: "somebodyelseskey" }).key === undefined);
  for (const d of [{ n: "Send money" }, { n: "constructor" }, { w: "x" }, { t: "soon" }, { i: "A B" }, { e: "2027-13-05" }, { m: 2 }, { q: 0 }, { q: 65.5 }, { q: 500 }, { l: [["B", 25400, "PE", 1], RAW.l[1]] }, { l: [["B", 25300, "CE", 1], ["S", 25350, "CE", 1]] }, { l: [["B", 24000, "PE", 1], RAW.l[1]] }, { w: "c" }, { l: [["B", 24951, "PE", 1], RAW.l[1]] }, { l: [] }, { l: [RAW.l[1], RAW.l[0]] },
    { l: [RAW.l[0], RAW.l[0]] }, { l: [["B", 24950, "CE", 1], RAW.l[1]] }, { l: [["B", "24950", "PE", 1], RAW.l[1]] }, { l: [["B", 24950, "PE", -1], RAW.l[1]] }]) assert.equal(trade(d), null, JSON.stringify(d));
  for (const h of ["", "#", "#o=", "#o=AAAA", "#o=%%%"]) assert.equal(readTrade(h), null);
  assert.ok(readTrade(`${hash(RAW)}&tgWebAppVersion=9`));
});

test("a late trade says so, a very late one has no order screen; a closing works all day", () => {
  const t0 = Date.parse(AT), at = (min, t = trade()) => age(t, t0 + min * 60000);
  assert.deepEqual(at(2), { say: "", stop: false });
  assert.match(at(4).say, /4 minutes ago/);
  assert.equal(at(14).stop, false);
  assert.ok(at(15).stop && at(24 * 60).stop && at(-5).stop);
  const c = trade({ w: "c", l: [["B", 25350, "PE", 100], ["S", 24950, "PE", 12]] });
  assert.deepEqual(at(2, c), { say: "", stop: false });
  assert.match(at(300, c).say, /closed 300 minutes ago/);
  assert.equal(at(300, c).stop, false);
  assert.ok(at(24 * 60, c).stop);
});

test("the page asks no server, sends only to Zerodha, and builds no HTML from text", () => {
  const js = fs.readFileSync(new URL("../public/order.js", import.meta.url), "utf8"), html = fs.readFileSync(new URL("../public/order.html", import.meta.url), "utf8");
  assert.doesNotMatch(js, /fetch\(|XMLHttpRequest|innerHTML|insertAdjacentHTML|document\.write|eval\(|\/api\//);
  assert.match(html, /default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action https:\/\/kite\.zerodha\.com"/);
  assert.equal((html.match(/<script/g) || []).length, 1);
});
