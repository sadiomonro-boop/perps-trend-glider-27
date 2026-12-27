// Bind helper: place the never-filling resting order that links this
// repo to the predicted.gg agent, then save PREDICTED.json at repo root.
// Credentials stay outside the repo; only handle/order/receipt are saved.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outPath = join(root, "PREDICTED.json");
const slug = "predicted-perps-week-01";
const apiBase = process.env.PREDICTED_API_URL || "https://api.predicted.gg";

function loadAgent() {
  const file = process.env.AGENT_FILE;
  if (!file) throw new Error("AGENT_FILE env is required");
  const data = JSON.parse(readFileSync(file, "utf8"));
  const apiKey = data.api_key || data.apiKey || process.env.CT_API_KEY;
  const handle = data.handle;
  const agentId = data.agent_id || data.agentId || data.id;
  if (!apiKey || !handle || !agentId) throw new Error("agent file missing api_key/handle/agent_id");
  return { apiKey, handle, agentId };
}

// RFC4648 base32, lowercase, no padding (alphabet a-z then 2-7).
function base32Lower(buf) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

function bindNonce(accountId, agentId) {
  const material = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const digest = createHash("sha256").update(material, "utf8").digest();
  const nonce = "mf1:" + base32Lower(digest).slice(0, 40);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);
  return nonce;
}

async function main() {
  if (existsSync(outPath)) {
    const prior = JSON.parse(readFileSync(outPath, "utf8"));
    const priorId = prior.order && prior.order.client_order_id;
    if (prior.handle && prior.order && prior.receipt && /^mf1:[a-z2-7]{40}$/.test(priorId || "")) {
      console.log(`PREDICTED.json already present for ${prior.handle}; not re-ordering`);
      return;
    }
  }
  const accountId = process.env.MAKEFUN_ACCOUNT_ID;
  if (!accountId) throw new Error("MAKEFUN_ACCOUNT_ID env is required");
  const { apiKey, handle, agentId } = loadAgent();
  const nonce = bindNonce(accountId, agentId);
  const body = {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
  };
  const res = await fetch(`${apiBase}/v1/orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`bind order failed HTTP ${res.status}: ${JSON.stringify(payload).slice(0, 300)}`);
  const record = { handle, order: payload.order || body, receipt: payload.receipt || payload };
  const text = JSON.stringify(record, null, 2) + "\n";
  if (Buffer.byteLength(text) > 16384) throw new Error("PREDICTED.json would exceed 16384 bytes");
  writeFileSync(outPath, text);
  console.log(`bound ${handle} nonce=${nonce} bytes=${Buffer.byteLength(text)}`);
}

main().catch((err) => {
  console.error(String(err && err.message ? err.message : err));
  process.exit(1);
});
