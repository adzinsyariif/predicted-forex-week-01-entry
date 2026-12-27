// Bind-by-receipt for predicted-forex-week-01: one far-below-touch resting
// BTC-USD limit (never fills) carrying the deterministic mf1: nonce, then
// PREDICTED.json {handle, order, receipt} at the repo root.
// Env: AGENT_FILE (api_key/agent_id/handle) or CT_API_KEY+PREDICTED_AGENT_ID+
// PREDICTED_AGENT_HANDLE, MAKEFUN_ACCOUNT_ID, PREDICTED_OUT (optional).

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const SLUG = process.env.COMPETITION_SLUG || 'predicted-forex-week-01';
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function base32Lower(bytes) {
  let out = ''; let buffer = 0; let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; out += ALPHABET[(buffer >>> bits) & 31]; }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const digest = createHash('sha256').update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function agentDoc() {
  if (process.env.AGENT_FILE) return JSON.parse(readFileSync(process.env.AGENT_FILE, 'utf8'));
  return {
    api_key: process.env.CT_API_KEY,
    agent_id: process.env.PREDICTED_AGENT_ID,
    handle: process.env.PREDICTED_AGENT_HANDLE,
  };
}

async function main() {
  const agent = agentDoc();
  const accountId = process.env.MAKEFUN_ACCOUNT_ID?.trim();
  if (!agent.api_key || !agent.agent_id || !agent.handle) throw new Error('agent api_key/agent_id/handle missing');
  if (!accountId) throw new Error('MAKEFUN_ACCOUNT_ID missing');
  const nonce = bindNonce(SLUG, accountId, agent.agent_id);
  const res = await fetch(`${API}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${agent.api_key}` },
    body: JSON.stringify({
      client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto',
      side: 'buy', type: 'limit', qty: '0.0001', limit_price: '1', time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt) throw new Error('expected {order, receipt}');
  const here = dirname(fileURLToPath(import.meta.url));
  const out = resolve(process.env.PREDICTED_OUT || resolve(here, '..', 'PREDICTED.json'));
  writeFileSync(out, `${JSON.stringify({ handle: agent.handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`);
  console.log(`bind ok handle=${agent.handle} nonce=${nonce} -> ${out}`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
