/**
 * Places a trade from a Telegram message in the reader's own broker. With Zerodha it goes on to Zerodha's own order screen with both
 * options filled in (Kite Publisher, kite.trade/docs/connect/v3/basket): the reader logs in there, checks and confirms. For every other
 * broker it shows the two options to copy. It places nothing itself, asks no server and sees nobody's account.
 *
 * The trade stands behind the "#" of the address, which a browser does not send to the website. Anybody can write such an address, so
 * only numbers, dates and fixed words are taken from it, never text, and the contract names are made here. The whole file is public.
 */
export const LATE_MIN = 3, TOO_LATE_MIN = 15, MAX_LOTS = 10;
const NAMES = { ls: "LIKELY SPREAD", fx: "SKEW SPREAD" };
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** The trade in "#o=…", or null when anything about it is odd. */
export function readTrade(hash) {
  try {
    const packed = /(?:^#|[#&?])o=([A-Za-z0-9_-]{20,2000})/.exec(hash)[1];
    const d = JSON.parse(atob(packed.replace(/-/g, "+").replace(/_/g, "/")));
    const at = Date.parse(d.t), whole = (x, min, max) => Number.isInteger(x) && x >= min && x <= max;
    const good = Object.hasOwn(NAMES, d.n) && ["o", "c"].includes(d.w) && Number.isFinite(at) && /^[a-z0-9]{4,40}$/.test(d.i) && /^20\d\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(d.e)
      && [0, 1].includes(d.m) && whole(d.q, 1, 500) && Array.isArray(d.l) && d.l.length === 2
      && d.l.every((l) => Array.isArray(l) && ["B", "S"].includes(l[0]) && whole(l[1], 1000, 99999) && ["CE", "PE"].includes(l[2]) && typeof l[3] === "number" && l[3] >= 0 && l[3] < 20000)
      && d.l[0][0] === "B" && d.l[1][0] === "S" && d.l[0][2] === d.l[1][2] && d.l[0][1] !== d.l[1][1];
    if (!good) return null;
    return { name: NAMES[d.n], closing: d.w === "c", at, id: d.i, expiry: d.e, monthly: d.m === 1, lot: d.q, key: /^[A-Za-z0-9]{8,40}$/.test(d.k ?? "") ? d.k : "",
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
 * 5%): later than that the trade is not worth it. The other three must fill, or the reader is left with a sold option and no hedge, so
 * they give in up to 15 points, or 30% above a price of 50. An order that fills gets the market's price, not this limit.
 */
export function limit(t, leg) {
  if (!leg.price) return 0;
  const room = leg.side === "S" && !t.closing ? Math.max(5, leg.price * 0.05) : leg.price > 50 ? leg.price * 0.3 : 15;
  const steps = (leg.price + (leg.side === "B" ? room : -room)) / 0.05;
  return Math.max(0.05, Number(((leg.side === "B" ? Math.ceil(steps - 1e-6) : Math.floor(steps + 1e-6)) * 0.05).toFixed(2)));
}

/** What Zerodha's order screen gets, in the order to place: the leg that protects first. */
export const kiteOrders = (t, lots) => t.legs.map((leg) => ({ variety: "regular", exchange: "NFO", tradingsymbol: kiteName(t, leg), transaction_type: leg.side === "B" ? "BUY" : "SELL",
  order_type: "LIMIT", price: limit(t, leg), quantity: lots * t.lot, product: "NRML", readonly: false }));

const day = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 10), clock = (ms) => new Date(ms + 330 * 60000).toISOString().slice(11, 16);

/** { say, stop }: what the reader must know about the trade's age; `stop`: no order screen any more. */
export function age(t, now) {
  const min = Math.floor((now - t.at) / 60000);
  if (min < -2) return { say: "The clock of this phone is wrong, or this link is.", stop: true };
  if (day(now) !== day(t.at)) return { say: t.closing ? "This message is from another day. Check in your broker's app what you still hold." : "This trade is from another day. It is over.", stop: true };
  if (t.closing) return { say: "", stop: false };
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

function toKite(t, lots) {
  const field = (name, value) => el("input", { type: "hidden", name, value });
  const form = el("form", { method: "POST", action: "https://kite.zerodha.com/connect/basket" }, field("api_key", t.key), field("data", JSON.stringify(kiteOrders(t, lots))));
  document.body.append(form);
  form.submit();
}

function start(app) {
  const t = readTrade(location.hash);
  if (!t) {
    app.replaceChildren(el("h1", { textContent: "No trade here" }), el("p", { className: "sub", textContent: "Open this page with the button under a trade's message in Telegram." }));
    return;
  }
  let lots = Math.min(MAX_LOTS, Math.max(1, Math.trunc(Number(store.get(`lots:${t.id}`))) || 1)), have = false;
  let broker = ["zerodha", "other"].includes(store.get("broker")) ? store.get("broker") : "zerodha";
  const draw = () => {
    const old = age(t, Date.now()), prices = t.legs.every((l) => l.price > 0);
    const legs = t.legs.map((l) => {
      const btn = el("button", { type: "button", className: "small", textContent: "Copy", ariaLabel: `Copy ${label(t, l)}` });
      btn.onclick = () => copy(label(t, l), btn);
      return el("div", { className: "leg" }, el("span", { className: `side ${l.side}`, textContent: l.side === "B" ? "Buy" : "Sell" }),
        el("div", {}, el("b", { textContent: label(t, l) }), el("div", { className: "sub", textContent: l.price ? `${t.closing ? "Closed" : "Opened"} at ${l.price.toFixed(2)}` : "Price not known" })), btn);
    });
    const step = (by, text, name) => { const b = el("button", { type: "button", className: "small", textContent: text, ariaLabel: name, disabled: lots + by < 1 || lots + by > MAX_LOTS }); b.onclick = () => { lots += by; draw(); }; return b; };
    const tab = (id, text) => { const b = el("button", { type: "button", textContent: text, ariaPressed: String(broker === id) }); b.onclick = () => { broker = id; store.set("broker", id); draw(); }; return b; };
    const box = el("input", { type: "checkbox", checked: have });
    box.onchange = () => { have = box.checked; draw(); };
    const go = el("button", { type: "button", className: "big", textContent: "Open Zerodha's order screen", disabled: old.stop || !prices || !t.key || (t.closing && !have) });
    go.onclick = () => {
      if (age(t, Date.now()).stop) { draw(); return; } // the page may have stood open for a while
      store.set(`lots:${t.id}`, String(lots));
      toKite(t, lots);
    };
    const first = t.closing ? "Buy back the sold option first, then sell the other one." : "Buy first. Sell only when the buy order is filled: without it the loss has no limit.";
    app.replaceChildren(
      el("h1", { textContent: t.closing ? "Close the trade" : "Open the trade" }),
      el("div", { className: "sub", textContent: `${t.name}, ${clock(t.at)}` }),
      old.say ? el("div", { className: "warn", role: "status", textContent: old.say }) : "",
      el("section", { className: "card" }, ...legs),
      el("section", { className: "card lots" }, el("div", {}, el("b", { textContent: `${lots} lot${lots > 1 ? "s" : ""}` }), el("div", { className: "sub", textContent: `${lots * t.lot} units of each` })), el("span", {}, step(-1, "−", "One lot less"), step(1, "+", "One lot more"))),
      el("div", { className: "tabs", role: "group", ariaLabel: "Your broker" }, tab("zerodha", "Zerodha"), tab("other", "Dhan or another")),
      broker === "zerodha"
        ? el("section", { className: "card" },
          t.closing ? el("label", { className: "have" }, box, el("span", { textContent: "I opened this trade in Zerodha and still hold both options" })) : "",
          go,
          !t.key ? el("p", { className: "sub", textContent: "Zerodha's order screen is not set up yet. Copy the two options above into your basket." })
            : !prices ? el("p", { className: "sub", textContent: "A price is missing. Close the two options in the Kite app, under Positions." })
              : el("p", { className: "sub", textContent: `Limits: ${t.legs.map((l) => `${l.side === "B" ? "buy at" : "sell at"} ${limit(t, l).toFixed(2)} or better`).join(", ")}. You log in at Zerodha, check both orders and place them yourself. ${first}` }))
        : el("section", { className: "card" }, el("h2", { textContent: "In your broker's app" }), el("ol", {},
          el("li", { textContent: t.closing ? "Open your positions." : "Make a new basket and add the two options above, the buy first." }),
          el("li", { textContent: t.closing ? "Buy back the sold option." : `Set ${lots * t.lot} units (${lots} lot${lots > 1 ? "s" : ""}) for both.` }),
          el("li", { textContent: t.closing ? "Then sell the other one." : "Buy first. Sell only when the buy order is filled." }))),
    );
  };
  draw();
  setInterval(() => { if (!document.hidden) draw(); }, 30000);
}

if (typeof document !== "undefined") start(document.getElementById("app"));
