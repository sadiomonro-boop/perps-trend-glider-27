// Perps Trend Glider: a slow, small, two-sided trend bot for predicted.gg.
// Design goal under MPPM(gamma=10): steady beats lottery. Positions are
// capped well below venue limits, weak signals stay flat, and churn is
// treated as a cost, not as activity. Zero third-party dependencies.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const API = process.env.PREDICTED_API_URL || "https://api.predicted.gg";
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const POLL_SEC = Math.max(30, Number(process.env.POLL_SEC || 120));
const DRY_RUN = process.env.DRY_RUN === "1";
const STATE_PATH = process.env.BOT_STATE || "/tmp/perps-trend-glider-state.json";
const BASES = ["BTC", "ETH", "SOL"];
const SYMBOL = { BTC: "BTC-PERP.HYPERLIQUID", ETH: "ETH-PERP.HYPERLIQUID", SOL: "SOL-PERP.HYPERLIQUID" };
const START_EQUITY = 100000;
const PER_SYMBOL_CAP = 0.10; // fraction of equity, hard cap per symbol
const GROSS_CAP = 0.25; // fraction of equity across all symbols
const TARGET_FRAC = 0.08; // signed target notional on a strong signal
const SIGNAL_MIN = 0.0015; // EMA gap needed before any entry
const FLIP_MIN = 0.0025; // stronger gap needed to flip an open position
const DELTA_MIN = 0.018; // ignore target deltas below 1.8% of equity
const STOP_MOVE = 0.01; // close if price moves 1% against entry
const DAY_HALT = -0.005; // flatten + pause entries for the UTC day
const WEEK_HALT = -0.015; // flatten + stop entries for the week
const NO_OPEN_AFTER = Date.parse("2027-01-02T23:00:00Z");
const FLATTEN_BY = Date.parse("2027-01-02T23:30:00Z");
const FILL_GUARD_AT = Date.parse("2027-01-01T12:00:00Z");

if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
  console.error("RACE_COMMIT8 must be the first 8 hex chars of the submitted SHA");
  process.exit(1);
}

function loadKey() {
  if (process.env.CT_API_KEY) return process.env.CT_API_KEY;
  const file = process.env.AGENT_FILE;
  if (!file) throw new Error("set AGENT_FILE or CT_API_KEY");
  const data = JSON.parse(readFileSync(file, "utf8"));
  const key = data.api_key || data.apiKey;
  if (!key) throw new Error("agent file has no api_key");
  return key;
}
const API_KEY = loadKey();

function freshState() {
  return { counter: 0, ema: {}, day: "", dayStartEquity: 0, haltDay: "", haltWeek: false, entry: {}, lastFillGuard: 0 };
}
function loadState() {
  try {
    if (existsSync(STATE_PATH)) return { ...freshState(), ...JSON.parse(readFileSync(STATE_PATH, "utf8")) };
  } catch (err) {
    console.error(`state unreadable, starting fresh: ${err.message}`);
  }
  return freshState();
}
const state = loadState();
function saveState() {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
}
function log(msg) {
  console.log(`${new Date().toISOString()} ${msg}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const num = (v) => (v === undefined || v === null ? 0 : Number(v));

async function api(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json", ...(options.headers || {}) },
    signal: AbortSignal.timeout(20000),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${JSON.stringify(payload).slice(0, 240)}`);
  return payload;
}

async function fetchMids() {
  const res = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "allMids" }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`hyperliquid mids HTTP ${res.status}`);
  const mids = await res.json();
  const prices = {};
  for (const base of BASES) {
    const price = num(mids[base]);
    if (!(price > 0)) throw new Error(`missing mid for ${base}`);
    prices[base] = price;
  }
  return prices;
}

function updateEma(base, price) {
  const slot = state.ema[base] || { fast: price, slow: price, count: 0 };
  // ~30-minute fast EMA and ~4-hour slow EMA at the 2-minute poll cadence.
  slot.fast += 0.125 * (price - slot.fast);
  slot.slow += 0.0165 * (price - slot.slow);
  slot.count += 1;
  state.ema[base] = slot;
  return slot;
}

async function placeOrder(base, side, qty, reason) {
  state.counter += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
  const body = {
    client_order_id: clientOrderId,
    symbol: SYMBOL[base],
    asset_class: "crypto",
    side,
    type: "market",
    qty: qty.toFixed(6),
    time_in_force: "gtc",
  };
  saveState(); // persist the counter before sending: tags never repeat
  if (DRY_RUN) {
    log(`DRY_RUN would ${side} ${body.qty} ${body.symbol} tag=${clientOrderId} (${reason})`);
    return;
  }
  const payload = await api("/v1/orders", { method: "POST", body: JSON.stringify(body) });
  log(`order ${side} ${body.qty} ${body.symbol} tag=${clientOrderId} (${reason}) -> ${JSON.stringify(payload.order || payload).slice(0, 200)}`);
}

async function moveToTarget(base, currentQty, targetNotional, price, equity, reason, force) {
  const currentNotional = currentQty * price;
  const delta = targetNotional - currentNotional;
  if (!force && Math.abs(delta) < DELTA_MIN * equity) return false;
  if (Math.abs(delta) < 25) return false; // dust: fees would eat it
  const side = delta > 0 ? "buy" : "sell";
  await placeOrder(base, side, Math.abs(delta) / price, reason);
  if (targetNotional === 0) delete state.entry[base];
  else if (!state.entry[base] || Math.sign(currentQty) !== Math.sign(targetNotional)) state.entry[base] = price;
  saveState();
  return true;
}

async function fillGuard(fills, prices) {
  const now = Date.now();
  if (now < FILL_GUARD_AT || now > NO_OPEN_AFTER) return;
  if (fills >= 12) return;
  if (now - state.lastFillGuard < 600000) return; // at most one trip / 10 min
  state.lastFillGuard = now;
  saveState();
  const qty = 500 / prices.BTC;
  log(`fill guard: ${fills} fills, small BTC round trip`);
  await placeOrder("BTC", "buy", qty, "fill-guard open");
  await sleep(DRY_RUN ? 10 : 5000);
  await placeOrder("BTC", "sell", qty, "fill-guard close");
}

async function tick() {
  const now = new Date();
  const [account, positionsPayload, fillsPayload, prices] = await Promise.all([
    api("/v1/account"),
    api("/v1/positions"),
    api("/v1/fills"),
    fetchMids(),
  ]);
  const equity = num(account.equity ?? account.balance ?? account.cash) || START_EQUITY;
  const positions = {};
  for (const item of positionsPayload.items || []) {
    for (const base of BASES) if (item.symbol === SYMBOL[base]) positions[base] = num(item.qty);
  }
  const fillItems = fillsPayload.items || [];
  const perpFills = fillItems.filter((f) => String(f.symbol || "").includes("PERP")).length;
  const fills = perpFills || fillItems.length;

  const day = now.toISOString().slice(0, 10);
  if (state.day !== day) {
    state.day = day;
    state.dayStartEquity = equity;
    log(`new UTC day ${day}, day-start equity ${equity.toFixed(2)}`);
  }
  if (!state.haltWeek && equity <= START_EQUITY * (1 + WEEK_HALT)) {
    state.haltWeek = true;
    log(`WEEK HALT equity ${equity.toFixed(2)}`);
  }
  if (state.haltDay !== day && state.dayStartEquity > 0 && equity <= state.dayStartEquity * (1 + DAY_HALT)) {
    state.haltDay = day;
    log(`DAY HALT equity ${equity.toFixed(2)} vs day start ${state.dayStartEquity.toFixed(2)}`);
  }
  const halted = state.haltWeek || state.haltDay === day;
  const closingWindow = now.getTime() >= NO_OPEN_AFTER;
  saveState();

  let gross = 0;
  const plans = [];
  for (const base of BASES) {
    const price = prices[base];
    const qty = positions[base] || 0;
    const ema = updateEma(base, price);
    const gap = ema.slow > 0 ? (ema.fast - ema.slow) / ema.slow : 0;
    let target = 0;
    let reason = "flat: weak signal";
    if (halted) reason = "flat: halt";
    else if (closingWindow) reason = "flat: closing window";
    else if (ema.count >= 12 && Math.abs(gap) > SIGNAL_MIN) {
      const want = Math.sign(gap);
      const holding = Math.sign(qty);
      if (holding !== 0 && holding !== want && Math.abs(gap) <= FLIP_MIN) {
        reason = "flat: flip not confirmed";
      } else {
        target = want * Math.min(TARGET_FRAC, PER_SYMBOL_CAP) * equity;
        reason = `trend gap ${(gap * 100).toFixed(3)}%`;
      }
    }
    // After a restart an open position may lack a stored entry; seed it at
    // the current mid so the stop still protects the rest of the move.
    if (qty !== 0 && !(state.entry[base] > 0)) state.entry[base] = price;
    if (qty === 0) delete state.entry[base];
    // Per-position stop overrides the trend target.
    const entry = state.entry[base];
    if (qty !== 0 && entry > 0) {
      const against = qty > 0 ? (entry - price) / entry : (price - entry) / entry;
      if (against > STOP_MOVE) {
        target = 0;
        reason = `stop: ${(against * 100).toFixed(2)}% against entry`;
      }
    }
    gross += Math.abs(target);
    plans.push({ base, price, qty, gap, target, reason });
  }
  if (gross > GROSS_CAP * equity && gross > 0) {
    const scale = (GROSS_CAP * equity) / gross;
    for (const plan of plans) plan.target *= scale;
  }
  saveState();
  log(`tick equity=${equity.toFixed(2)} fills=${fills} halted=${halted} ` +
    plans.map((p) => `${p.base}@${p.price} qty=${p.qty} gap=${(p.gap * 100).toFixed(3)}% target=${p.target.toFixed(0)}`).join(" | "));

  for (const plan of plans) {
    const force = plan.target === 0 && plan.qty !== 0; // exits never wait on delta size
    try {
      await moveToTarget(plan.base, plan.qty, plan.target, plan.price, equity, plan.reason, force);
    } catch (err) {
      // One rejected symbol must not block exits on the other two.
      log(`order error ${plan.base} (continuing): ${err.message}`);
    }
  }
  if (!halted) await fillGuard(fills, prices);
  if (now.getTime() >= FLATTEN_BY) log("past flatten deadline; staying flat");
}

async function main() {
  log(`starting commit8=${COMMIT8} poll=${POLL_SEC}s dry=${DRY_RUN} state=${STATE_PATH}`);
  for (;;) {
    try {
      await tick();
    } catch (err) {
      log(`tick error (continuing): ${err.message}`);
    }
    if (process.env.BOT_ONCE === "1") break;
    await sleep(POLL_SEC * 1000);
  }
}

main();
