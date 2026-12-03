import { Router, type Request } from "express";

/**
 * Our own controllable page for live demos ("422 靶页").
 * - normal mode: items live in <article class="rp-item"> → the target skill passes.
 * - redesigned mode: same content, new markup → the skill's checks fail → buyer gets 422 and is not charged.
 * Admin actions need ADMIN_TOKEN so strangers can't break the demo.
 */
interface Item {
  id: string;
  title: string;
  price: number;
  updated: string;
}

const state: { mode: "normal" | "redesigned"; items: Item[] } = {
  mode: "normal",
  items: [
    { id: "hbar-usdc", title: "HBAR / USDC pool", price: 0.0712, updated: new Date().toISOString() },
    { id: "sauce-hbar", title: "SAUCE / HBAR pool", price: 0.0418, updated: new Date().toISOString() },
    { id: "hbarx-hbar", title: "HBARX / HBAR pool", price: 1.2031, updated: new Date().toISOString() },
    { id: "usdc-usdt", title: "USDC / USDT pool", price: 1.0001, updated: new Date().toISOString() },
  ],
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function page(): string {
  const rows =
    state.mode === "normal"
      ? state.items
          .map(
            (i) => `<article class="rp-item"><h3>${esc(i.title)}</h3><span class="rp-price">${i.price}</span>
  <time datetime="${i.updated}">${i.updated.slice(11, 19)}</time><a href="/demo/target/${i.id}">details</a></article>`,
          )
          .join("\n")
      : state.items
          .map(
            (i) => `<div class="card-v2"><div class="name">${esc(i.title)}</div><b>${i.price} HBAR</b>
  <small>${i.updated}</small><button data-id="${i.id}">Open</button></div>`,
          )
          .join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Demo target · ${state.mode}</title>
<style>body{font:14px system-ui;margin:40px;background:#fafafa}article,.card-v2{background:#fff;border:1px solid #eee;border-radius:12px;padding:12px 16px;margin:8px 0;max-width:520px}</style>
</head><body><h1>Demo pool board <small>(${state.mode})</small></h1>
<p>This page belongs to ReplayPay and is used to demo skill replays and "site changed → not charged".</p>
${rows}
</body></html>`;
}

const authorized = (req: Request, token: string) => req.get("x-admin-token") === token || req.query.token === token;

export function targetRouter(adminToken: string): Router {
  const r = Router();
  r.get("/demo/target", (_req, res) => {
    res.type("html").send(page());
  });
  r.get("/demo/target/state", (_req, res) => {
    res.json(state);
  });
  r.post("/demo/target/admin", (req, res) => {
    if (!authorized(req, adminToken)) {
      res.status(401).json({ error: "admin token required" });
      return;
    }
    const action = String(req.body?.action ?? req.query.action ?? "");
    if (action === "break") state.mode = "redesigned";
    else if (action === "fix") state.mode = "normal";
    else if (action === "tick") {
      // move one price and add a new item so the next run shows a real diff
      const i = state.items[Math.floor(Math.random() * state.items.length)];
      i.price = Number((i.price * (1 + (Math.random() - 0.5) / 25)).toFixed(4));
      i.updated = new Date().toISOString();
    } else if (action === "add") {
      const n = state.items.length + 1;
      state.items.unshift({ id: `new-pool-${n}`, title: `NEW${n} / HBAR pool`, price: 0.01 * n, updated: new Date().toISOString() });
    } else {
      res.status(400).json({ error: "action must be break | fix | tick | add" });
      return;
    }
    res.json({ ok: true, mode: state.mode, items: state.items.length });
  });
  return r;
}
