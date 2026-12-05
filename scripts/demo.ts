/** Demo controls for the recorded MVP walkthrough. Uses the local ADMIN_TOKEN; never prints it. */
import "dotenv/config";

const base = (process.env.ENS_BACKEND_URL ?? "https://replaypay.zqsanjingshou.workers.dev").replace(/\/$/, "");
const token = process.env.ADMIN_TOKEN;
const step = process.argv[2] ?? "status";

async function call(path: string, body?: object) {
  const res = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(token ? { "x-admin-token": token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json: unknown = text;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, json };
}

try {
  if (step !== "status" && !token) throw new Error("Set ADMIN_TOKEN in .env");
  if (step === "reset") {
    // Back to the opening scene: original page layout, original skill version.
    console.log("page fix  →", (await call("/demo/target/admin", { action: "fix" })).status);
    console.log("skill reset →", (await call("/admin/skills/target/reset", {})).status);
  } else if (step === "break") {
    console.log("site redesigned →", (await call("/demo/target/admin", { action: "break" })).status);
  } else if (step !== "status") {
    throw new Error("Usage: npm run demo -- status | reset | break");
  }
  const skill = await call("/skills/target");
  const models = await call("/advisor/models?skill=target");
  console.log(JSON.stringify({ backend: base, skill: skill.json, advisor: models.status === 200 ? models.json : `HTTP ${models.status}` }, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "demo control failed");
  process.exitCode = 1;
}
