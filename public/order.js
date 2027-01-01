/**
 * Places a trade from a Telegram message in the reader's own broker. With Zerodha it goes on to Zerodha's own order screen with the
 * order filled in (Kite Publisher, kite.trade/docs/connect/v3/basket): the reader logs in there, checks and confirms. For every other
 * broker it shows the two options to copy. It places nothing itself, asks no server and sees nobody's account.
 *
 * The trade stands behind the "#" of the address, which a browser does not send to the website. Anybody can write such an address, so
 * only numbers, dates and fixed words are taken from it, never text, only a spread with its protection on the right side is accepted,
 * and the contract names are made here. The whole file is public.
 *
 * Two steps, one order each: Zerodha takes both orders of a basket at once, and in a fast market the sale could fill and the buy not.
 */
/** The key of the owner's free Publisher app. Zerodha means it to stand in a page; it opens no account. Empty = not set up. */
export const KITE_KEY = "6lvmespzhpdenkzp";
export const LATE_MIN = 3, TOO_LATE_MIN = 15, MAX_LOTS = 10;
const NAMES = { ls: "LIKELY SPREAD", fx: "SKEW SPREAD" };
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** The bought option must limit the loss of the sold one: below it for puts, above it for calls, at most 1,000 points away. Closing is the other way round. */
function protects(d) {
  const [b, s] = d.w === "o" ? [d.l[0][1], d.l[1][1]] : [d.l[1][1], d.l[0][1]], width = d.l[0][2] === "PE" ? s - b : b - s;
  return width >= 50 && width <= 1000;
}

/** The trade in "#o=…", or null when anything about it is odd. */
export function readTrade(hash) {
  try {
    const packed = /(?:^#|[#&?])o=([A-Za-z0-9_-]{20,2000})/.exec(hash)[1];
    const d = JSON.parse(atob(packed.replace(/-/g, "+").replace(/_/g, "/")));
    const at = Date.parse(d.t), whole = (x, min, max) => Number.isInteger(x) && x >= min && x <= max;
    const good = Object.hasOwn(NAMES, d.n) && ["o", "c"].includes(d.w) && Number.isFinite(at) && /^[a-z0-9]{4,40}$/.test(d.i) && /^20\d\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(d.e)
      && [0, 1].includes(d.m) && whole(d.q, 10, 200) && Array.isArray(d.l) && d.l.length === 2
      && d.l.every((l) => Array.isArray(l) && ["B", "S"].includes(l[0]) && whole(l[1], 1000, 99999) && l[1] % 50 === 0 && ["CE", "PE"].includes(l[2]) && typeof l[3] === "number" && l[3] >= 0 && l[3] < 20000)
      && d.l[0][0] === "B" && d.l[1][0] === "S" && d.l[0][2] === d.l[1][2] && protects(d);
    if (!good) return null;
    return { name: NAMES[d.n], closing: d.w === "c", at, id: d.i, expiry: d.e, monthly: d.m === 1, lot: d.q,
      legs: d.l.map(([side, strike, opt, price]) => ({ side, strike, opt, price })) };
  } catch (e) {
    return null;
  }
}

/** Zerodha's name of a contract: NIFTY2710525300CE (a week), NIFTY27JAN25300CE (the month's last expiry). */
export function kiteName(t, leg) {
  const [y, m, d] = t.expiry.split("-");
  return `NIFTY${y.slice(2)}${t.monthly ? MONTHS[m - 1] : "123456789OND"[m - 1] + d}${leg.strike}${leg.opt}`;
}

export const label = (t, leg) => { const [, m, d] = t.expiry.split("-"); return `NIFTY ${d} ${MONTHS[m - 1]} ${leg.strike} ${leg.opt}`; };

/**
 * A limit that fills at today's best price unless the market has run away. The sale that opens the trade gives in little (5 points or
 * 5%): later than that the trade is not worth it. The other three should fill at once, so
 * they give in up to 15 points, or 30% above a price of 50. An order that fills gets the market's price, not this limit.
 */
export function limit(t, leg) {
  if (!leg.price) return 0;
  const room = leg.side === "S" && !t.closing ? Math.max(5, leg.price * 0.05) : leg.price > 50 ? leg.price * 0.3 : 15;
  const steps = (leg.price + (leg.side === "B" ? room : -room)) / 0.05;
  return Math.max(0.05, Number(((leg.side === "B" ? Math.ceil(steps - 1e-6) : Math.floor(steps + 1e-6)) * 0.05).toFixed(2)));
}

/** What Zerodha's order screen gets for step 0 (the buy) or 1 (the sale). readonly: the number cannot be changed there, so both steps stay equal. */
export const kiteOrder = (t, lots, which) => ((leg) => ({ variety: "regular", exchange: "NFO", tradingsymbol: kiteName(t, leg), transaction_type: leg.side === "B" ? "BUY" : "SELL",
  order_type: "LIMIT", price: limit(t, leg), quantity: lots * t.lot, product: "NRML", readonly: true }))(t.legs[which]);

const day = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 10), clock = (ms) => new Date(ms + 330 * 60000).toISOString().slice(11, 16);

/** { say, stop }: what the reader must know about the trade's age; `stop`: no order screen any more. */
export function age(t, now) {
  const min = Math.floor((now - t.at) / 60000);
  if (min < -2) return { say: "The clock of this phone is wrong, or this link is.", stop: true };
  if (day(now) !== day(t.at)) return { say: t.closing ? "This message is from another day. Check in your broker's app what you still hold." : "This trade is from another day. It is over.", stop: true };
  if (t.closing) return { say: min >= LATE_MIN ? `This trade was closed ${min} minutes ago. The prices may have moved. If an order does not fill, change its price in Kite.` : "", stop: false };
  if (min >= TOO_LATE_MIN) return { say: `This trade was opened ${min} minutes ago. That is too late to join.`, stop: true };
  return { say: min >= LATE_MIN ? `This trade was opened ${min} minutes ago. The price may have moved a lot since.` : "", stop: false };
}

// the page ─────────────────────────────────────────────────────────────────────────────────────────────────────
function el(tag, props = {}, ...kids) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter((k) => k !== null && k !== ""));
  return n;
}
const store = { get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* not remembered */ } } };

async function copy(text, button) {
  const was = button.textContent;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
  } catch (e) {
    button.textContent = "Not copied";
  }
  setTimeout(() => { button.textContent = was; }, 1500);
}

function toKite(t, lots, which) {
  const field = (name, value) => el("input", { type: "hidden", name, value });
  const form = el("form", { method: "POST", action: "https://kite.zerodha.com/connect/basket" }, field("api_key", KITE_KEY), field("data", JSON.stringify([kiteOrder(t, lots, which)])));
  document.body.append(form);
  form.submit();
}

/** "#o=…" of this visit; Zerodha sends the reader back without it, so the last one is kept on this phone. */
function here() {
  const t = readTrade(location.hash);
  if (t) store.set("last", location.hash);
  return t ?? (location.hash ? null : readTrade(store.get("last") ?? ""));
}

function start(app) {
  const t = here();
  if (!t) {
    app.replaceChildren(el("h1", { textContent: "No trade here" }), el("p", { className: "sub", textContent: "Open this page with the button under a trade's message in Telegram." }));
    return;
  }
  const sentKey = (which) => `sent:${t.id}:${t.closing ? "c" : "o"}${which}`;
  const opened = Math.trunc(Number(store.get(`lots:${t.id}`))) || 0; // what was opened on this phone, 0 = not known
  let lots = Math.min(MAX_LOTS, opened || (t.closing ? 0 : 1)), have = false, filled = false;
  let broker = ["zerodha", "other"].includes(store.get("broker")) ? store.get("broker") : "zerodha";

  const send = (which) => {
    if (age(t, Date.now()).stop && !(which === 1 && store.get(sentKey(0)))) { draw(); return; } // the page may have stood open for a while
    if (store.get(sentKey(which)) && !window.confirm("You already opened the order screen for this step. Open it again only if that order was not placed. Otherwise you order twice.")) return;
    store.set(sentKey(which), String(Date.now()));
    if (!t.closing) store.set(`lots:${t.id}`, String(lots));
    have = filled = false;
    draw();
    toKite(t, lots, which);
  };

  const draw = () => {
    const focus = document.activeElement?.id, old = age(t, Date.now()), sent = [0, 1].map((w) => Number(store.get(sentKey(w))) || 0);
    const legs = t.legs.map((l, n) => {
      const btn = el("button", { type: "button", className: "small", id: `copy${n}`, textContent: "Copy", ariaLabel: `Copy ${label(t, l)}` });
      btn.onclick = () => copy(label(t, l), btn);
      return el("div", { className: "leg" }, el("span", { className: `side ${l.side}`, textContent: l.side === "B" ? "Buy" : "Sell" }),
        el("div", {}, el("b", { textContent: label(t, l) }), el("div", { className: "sub", textContent: l.price ? `${t.closing ? "Closed" : "Opened"} at ${l.price.toFixed(2)}` : "Price not known" })), btn);
    });
    const step = (by, text, name) => { const b = el("button", { type: "button", className: "small", id: by > 0 ? "more" : "less", textContent: text, ariaLabel: name, disabled: lots + by < 1 || lots + by > MAX_LOTS });
      b.onclick = () => {
        if (sent[0] && !window.confirm("You already opened an order screen for this trade. Change the lots only if no order was placed.")) return;
        if (sent[0]) { store.set(sentKey(0), ""); store.set(sentKey(1), ""); have = filled = false; }
        lots += by;
        draw();
      };
      return b;
    };
    const tab = (id, text) => { const b = el("button", { type: "button", id, textContent: text, ariaPressed: String(broker === id) }); b.onclick = () => { broker = id; store.set("broker", id); draw(); }; return b; };
    const tick = (id, text, on, set) => { const box = el("input", { type: "checkbox", id, checked: on }); box.onchange = () => { set(box.checked); draw(); }; return el("label", { className: "have" }, box, el("span", { textContent: text })); };
    const go = (which, text, ready) => {
      const b = el("button", { type: "button", className: "big", id: `go${which}`, textContent: text, disabled: !ready || !lots || !KITE_KEY || !t.legs[which].price });
      b.onclick = () => send(which);
      const l = t.legs[which];
      return [b, el("p", { className: "sub", textContent: `${sent[which] ? `Order screen opened at ${clock(sent[which])}. ` : ""}${l.price ? `Limit: ${l.side === "B" ? "buy" : "sell"} at ${limit(t, l).toFixed(2)} or better.` : "The price is not known: place this order in the Kite app."}` })];
    };
    const kite = () => [
      !KITE_KEY ? el("p", { className: "sub", textContent: "Zerodha's order screen is not set up yet. Place the two orders in the Kite app, one after the other." }) : "",
      el("h2", { textContent: t.closing ? "1. Buy back the sold option" : "1. Buy the protection" }),
      t.closing && !sent[0] ? tick("have", "I opened this trade in Zerodha and still hold both options", have, (on) => { have = on; }) : "",
      !old.stop ? el("p", { className: "sub", textContent: "Zerodha opens in the browser, not in the Kite app. It asks you to log in if this browser is not logged in yet. Its Place button sends a real order." }) : "",
      ...go(0, "Open the buy order at Zerodha", !old.stop && (!t.closing || have || sent[0])),
      el("h2", { textContent: t.closing ? "2. Sell the other option" : "2. Sell the second option" }),
      tick("filled", "In Kite, my buy order shows COMPLETE", filled, (on) => { filled = on; }),
      el("p", { className: "sub", textContent: "OPEN means it is still waiting: do not sell yet. If you no longer want it, cancel it in Kite." }),
      ...go(1, "Open the sell order at Zerodha", filled && Boolean(sent[0]) && (!old.stop || Boolean(sent[0]))),
      el("p", { className: "sub", textContent: t.closing ? "Never sell before the buy is complete: you would hold a sold option without protection." : "Never sell before the buy is complete: the loss would have no limit. If the sale does not fill, sell the option you bought again." }),
    ];
    const size = lots ? `${lots} lot${lots > 1 ? "s" : ""}` : "How many lots?";
    app.replaceChildren(
      el("h1", { textContent: t.closing ? "Close the trade" : "Open the trade" }),
      el("div", { className: "sub", textContent: `${t.name}, ${clock(t.at)}` }),
      old.say ? el("div", { className: "warn", role: "status", textContent: old.say }) : "",
      el("section", { className: "card" }, ...legs),
      el("section", { className: "card lots" }, el("div", {}, el("b", { textContent: size }), el("div", { className: "sub", textContent: !lots ? "Set the number you hold" : t.closing ? `${lots * t.lot} units of each. It must be what you hold.` : `${lots * t.lot} units of each` })), el("span", {}, step(-1, "−", "One lot less"), step(1, "+", "One lot more"))),
      el("div", { className: "tabs", role: "group", ariaLabel: "Your broker" }, tab("zerodha", "Zerodha"), tab("other", "Dhan or another")),
      el("section", { className: "card" }, ...(broker === "zerodha" ? kite() : [el("h2", { textContent: "In your broker's app" }), el("ol", {},
        ...(t.closing ? ["Open your positions.", "Buy back the sold option.", "When that order is complete, sell the other one."]
          : [`Buy the first option${lots ? `, ${lots * t.lot} units` : ""}.`, "When that order is complete, sell the second one, the same number.", "If the sale does not fill, sell the option you bought again."]).map((x) => el("li", { textContent: x })))])),
    );
    if (focus) document.getElementById(focus)?.focus();
  };
  draw();
  let shown = JSON.stringify(age(t, Date.now()));
  setInterval(() => { const now = JSON.stringify(age(t, Date.now())); if (!document.hidden && now !== shown) { shown = now; draw(); } }, 15000);
  window.addEventListener("pageshow", (e) => { if (e.persisted) { have = filled = false; draw(); } }); // back from Zerodha
}

if (typeof document !== "undefined") {
  start(document.getElementById("app"));
  window.addEventListener("hashchange", () => location.reload());
}
