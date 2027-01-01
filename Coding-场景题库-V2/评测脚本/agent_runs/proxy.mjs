// Gateway proxy: the only container holding the key. Candidates reach it on an internal network at
//   http://eval-proxy:8080/r/<runId>/<modelAlias>/v1/messages
// It pins the model, retries gateway faults, and logs per-request usage plus instruction-file evidence.
import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";

const { ANTHROPIC_BASE_URL: BASE, ANTHROPIC_AUTH_TOKEN: KEY } = process.env;
if (!BASE || !KEY) throw new Error("gateway env missing");
const MODELS = { kimi: "moonshot/kimi-k3.1-pro", deepseek: "deepseek-v4.1-flash" };
// The agents always see the ids in MODELS, so their configuration is identical on every upstream;
// only the name sent to the gateway changes.
const UPSTREAM_NAMES = { "ark.cn-beijing.volces.com": { kimi: "kimi-k3.1-pro", deepseek: "deepseek-v4.1-flash-1214" } };
const HOST = new URL(BASE).host;
const AGENTS_MD = readFileSync("/agents.md", "utf8").trim();
const MARKER = AGENTS_MD.split("\n").find((l) => l.length > 30);
const OUT = "/out";
const MAX_TRIES = 6;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const redact = (s) => String(s).replaceAll(KEY, "<redacted>");

function texts(node, out = []) {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) node.forEach((n) => texts(n, out));
  else if (node && typeof node === "object") texts(node.text ?? node.content ?? [], out);
  return out;
}

function mergeUsage(into, usage) {
  for (const [from, to] of [["input_tokens", "input"], ["output_tokens", "output"], ["cache_read_input_tokens", "cacheRead"], ["cache_creation_input_tokens", "cacheWrite"]]) {
    if (Number.isFinite(usage?.[from])) into[to] = Math.max(into[to], usage[from]);
  }
}

createServer(async (req, res) => {
  const m = /^\/r\/([\w.-]+)\/(\w+)\/v1\/messages(?:\?.*)?$/.exec(req.url);
  if (req.url === "/health") return res.end("ok");
  if (!m || req.method !== "POST" || !MODELS[m[2]]) {
    res.writeHead(404, { "content-type": "application/json" });
    return res.end('{"type":"error","error":{"type":"not_found_error","message":"not found"}}');
  }
  const [, runId, alias] = m;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const dir = `${OUT}/${runId}`;
  mkdirSync(dir, { recursive: true });
  const log = (row) => appendFileSync(`${dir}/requests.jsonl`, JSON.stringify(row) + "\n");

  const system = texts(body.system).join("\n");
  const everything = system + "\n" + texts(body.messages).join("\n");
  const row = {
    start: Date.now(),
    requestedModel: body.model,
    model: MODELS[alias],
    upstream: HOST,
    upstreamModel: UPSTREAM_NAMES[HOST]?.[alias] ?? MODELS[alias],
    thinking: body.thinking ?? null,
    effort: body.output_config?.effort ?? null,
    maxTokens: body.max_tokens,
    tools: (body.tools ?? []).map((t) => t.name),
    messages: body.messages?.length,
    systemSha: createHash("sha256").update(system).digest("hex").slice(0, 12),
    agentsMdInSystem: system.includes(AGENTS_MD),
    agentsMdAnywhere: everything.includes(AGENTS_MD),
    agentsMdMarker: everything.includes(MARKER),
    tries: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  if (body.model !== MODELS[alias]) {
    log({ ...row, end: Date.now(), status: 403, error: "model not allowed for this run" });
    res.writeHead(403, { "content-type": "application/json" });
    return res.end('{"type":"error","error":{"type":"permission_error","message":"model not allowed"}}');
  }
  if (!existsSync(`${dir}/first-request.json`)) writeFileSync(`${dir}/first-request.json`, JSON.stringify(body, null, 1));

  body.model = row.upstreamModel;
  const abort = new AbortController();
  res.on("close", () => { if (!res.writableFinished) abort.abort(); });
  const headers = { "content-type": "application/json", authorization: `Bearer ${KEY}`, "anthropic-version": req.headers["anthropic-version"] ?? "2023-06-01" };
  if (req.headers["anthropic-beta"]) headers["anthropic-beta"] = req.headers["anthropic-beta"];

  let up;
  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    const t = Date.now();
    try {
      up = await fetch(`${BASE}/v1/messages`, { method: "POST", headers, body: JSON.stringify(body), signal: abort.signal });
      if (up.ok) { row.tries.push({ status: up.status, ms: Date.now() - t }); break; }
      const text = redact(await up.text());
      row.tries.push({ status: up.status, ms: Date.now() - t, error: text.slice(0, 600) });
      up = { status: up.status, failedText: text };
    } catch (err) {
      row.tries.push({ status: 0, ms: Date.now() - t, error: redact(err.cause?.message ?? err.message).slice(0, 300) });
      up = { status: 502, failedText: '{"type":"error","error":{"type":"api_error","message":"gateway unreachable"}}' };
      if (abort.signal.aborted) break;
    }
    if (![0, 408, 409, 425, 429].includes(row.tries.at(-1).status) && up.status < 500) break;
    if (attempt < MAX_TRIES) await sleep(Math.min(60000, 2000 * 2 ** (attempt - 1)) * (0.75 + Math.random() / 2));
  }
  row.status = up.status;
  row.headersAt = Date.now();
  if (up.failedText !== undefined) {
    log({ ...row, end: Date.now(), clientAborted: abort.signal.aborted });
    res.writeHead(up.status, { "content-type": "application/json" });
    return res.end(up.failedText);
  }

  res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "application/json" });
  let buf = "";
  const sse = (up.headers.get("content-type") ?? "").includes("event-stream");
  const scan = (line) => {
    if (!line.startsWith("data:")) return;
    try {
      const d = JSON.parse(line.slice(5));
      mergeUsage(row.usage, d.usage ?? d.message?.usage);
      if (d.message?.model) row.responseModel = d.message.model;
      if (d.delta?.stop_reason) row.stopReason = d.delta.stop_reason;
      if (d.type === "message_stop") row.completed = true;
      if (d.type === "error") row.streamError = redact(JSON.stringify(d.error)).slice(0, 400);
    } catch { /* partial or non-JSON keepalive */ }
  };
  try {
    for await (const chunk of Readable.fromWeb(up.body)) {
      if (!res.write(chunk)) await new Promise((r) => { res.once("drain", r); res.once("close", r); });
      buf += chunk.toString("utf8");
      if (sse) { const lines = buf.split("\n"); buf = lines.pop(); lines.forEach(scan); }
    }
    if (!sse) { const d = JSON.parse(buf); mergeUsage(row.usage, d.usage); row.stopReason = d.stop_reason; row.completed = true; }
  } catch (err) {
    row.streamError = redact(err.cause?.message ?? err.message).slice(0, 300);
  }
  log({ ...row, end: Date.now(), clientAborted: abort.signal.aborted });
  if (row.streamError && !row.completed) res.destroy(); else res.end();
}).listen(8080, () => console.log("proxy ready"));
