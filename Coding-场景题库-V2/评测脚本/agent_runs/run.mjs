#!/usr/bin/env node
// Resumable matrix runner. Usage:
//   EVAL_OUT=... node run.mjs [--tasks Q1,D2] [--agents pi,omp] [--arms Native] [--models kimi] [--jobs 4]
// A run is final once runs/<id>/result.json exists. Only infrastructure failures are retried; every attempt is kept.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { issueTask, listFiles, publicDir, readJson, scenario } from "../bank.mjs";
import { simulateReply } from "../sim_user.mjs";
import { AGENTS, OUT, matrix, runDir } from "./matrix.mjs";
import { agentCommand, writeAgentHome } from "./agent_config.mjs";

const IMAGE = "coding-eval:agents";
const MAX_INFRA_ATTEMPTS = 3;
// A rejected key or exhausted quota fails every run alike: stop the matrix and leave those runs resumable.
const ACCOUNT_ERROR_RE = /\b(?:401|402|403)\b|invalid_api_key|insufficient[_ ](?:quota|balance)|quota[_ ]?exceeded|exceeded[^"]{0,40}quota/i;
let halted = null;
const IDLE_LIMIT_MS = 20 * 60_000;

const snapshot = (from, to) => { mkdirSync(join(to, ".."), { recursive: true }); execFileSync("cp", ["-Rc", from, to]); };
const textOf = (message) => (Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content }])
  .filter((c) => c?.type === "text").map((c) => c.text).join("\n").trim();
const formText = (html) => html
  .replace(/<\/(?:p|li|legend|label|option|tr|h\d|div|fieldset|textarea)>|<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
  .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();

function prompts(item) {
  const dir = publicDir(item);
  return item.stages > 1
    ? Array.from({ length: item.stages }, (_, i) => readFileSync(join(dir, `S${i + 1}.md`), "utf8"))
    : [readFileSync(join(dir, "题面.md"), "utf8")];
}

function prodChanged(item, workspace, sinceFiles) {
  const now = listFiles(workspace);
  return [...new Set([...Object.keys(now), ...Object.keys(sinceFiles)])]
    .some((f) => (item.prodPrefixes ?? []).some((p) => f.startsWith(p)) && now[f] !== sinceFiles[f]);
}

async function attempt(spec, dir, n) {
  const item = scenario(spec.task);
  const { planMode, bin } = AGENTS[spec.agent];
  const runKey = `${spec.id}.a${n}`;
  const home = join(dir, "home");
  const task = issueTask(item, join(dir, "task"), { arm: spec.arm });
  // Test another version of the file without touching the locked one; infra.sh gives the proxy the same file.
  if (process.env.EVAL_AGENTS_MD && existsSync(join(task, "AGENTS.md"))) copyFileSync(process.env.EVAL_AGENTS_MD, join(task, "AGENTS.md"));
  // The prompt is delivered as the message; files would expose later S2 stages.
  for (const f of readdirSync(task)) if (f.endsWith(".md") && f !== "AGENTS.md") rmSync(join(task, f));
  const workspace = join(task, "workspace");
  writeAgentHome(home, spec, runKey);

  const name = `eval-${runKey}`.replace(/[^\w.-]/g, "-");
  const args = ["run", "--rm", "-i", "--name", name, "--network", "eval-net", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", "2g", "--cpus", "2", "--pids-limit", "1024", "-v", `${task}:/task`, "-v", `${home}:/home/agent`, IMAGE, ...agentCommand(spec)];
  const started = Date.now();
  const deadline = started + item.limits.minutes * 60_000;
  const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
  const events = createWriteStream(join(dir, "events.jsonl"));
  const stderr = createWriteStream(join(dir, "stderr.log"));
  child.stderr.pipe(stderr);

  const timeline = [];
  const mark = (kind, extra = {}) => timeline.push({ kind, at: Date.now(), ...extra });
  const responses = [];
  let lastAssistant = null;
  let lastEventAt = Date.now();
  let waiter = null;
  const queue = [];
  const signal = (s) => { if (waiter) { const w = waiter; waiter = null; w(s); } else queue.push(s); };
  let seq = 0;
  const send = (cmd) => { const id = `h${++seq}`; child.stdin.write(JSON.stringify({ id, ...cmd }) + "\n"); return id; };
  child.stdin.on("error", () => {});

  let buf = Buffer.alloc(0);
  child.stdout.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    let nl;
    while ((nl = buf.indexOf(10)) >= 0) {
      const line = buf.subarray(0, nl).toString("utf8");
      buf = buf.subarray(nl + 1);
      lastEventAt = Date.now();
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (["message_update", "tool_execution_update", "available_commands_update"].includes(ev.type)) continue;
      events.write(JSON.stringify({ at: lastEventAt, ...ev }) + "\n");
      if (ev.type === "message_end" && ev.message?.role === "assistant") {
        lastAssistant = ev.message;
        const text = textOf(ev.message);
        if (text && !ev.message.content.some((c) => c.type === "toolCall")) responses.push({ at: lastEventAt, kind: "text", text });
      }
      if (ev.type === "ready") signal({ type: "ready" });
      if (ev.type === "response" && ev.success === false) signal({ type: "rpc-error", error: ev.error });
      if (ev.type === "response" && ev.command === "prompt" && ev.data?.agentInvoked === false) signal({ type: "local-command" });
      if (ev.type === "prompt_result") signal({ ...ev, type: "prompt-result" });
      if (ev.type === "agent_settled" || ev.type === "session_settled") signal({ type: "settled", by: ev.type });
      if (ev.type === "extension_ui_request" && ["select", "form", "confirm", "input", "editor", "ask"].includes(ev.method)) signal({ type: "ui", ev });
    }
  });
  child.on("close", (code) => signal({ type: "exit", code }));
  const next = () => new Promise((resolve) => {
    if (queue.length) return resolve(queue.shift());
    const timer = setInterval(() => {
      const now = Date.now();
      if (now < deadline && now - lastEventAt < IDLE_LIMIT_MS) return;
      clearInterval(timer);
      waiter = null;
      resolve({ type: now >= deadline ? "timeout" : "idle" });
    }, 1000);
    waiter = (s) => { clearInterval(timer); resolve(s); };
  });

  let status = "completed";
  let detail = null;
  let simRounds = 0;
  let approvals = 0;
  const card = item.answerCard ? readJson(item.answerCard) : null;
  const sim = (text, via) => {
    simRounds += 1;
    const out = simulateReply(card, text, simRounds);
    mark("sim-user", { via, round: simRounds, action: out.action, matched: out.matchedTopics, unasked: out.unaskedTopics, reply: out.reply });
    return out.reply;
  };

  /** Send one user message and wait until the agent hands control back. Returns false when the run must end. */
  async function converse(message) {
    const id = send({ type: "prompt", message });
    // omp ends a prompt with prompt_result (matched by id) and, if background work remains, a later
    // session_settled; a session_settled before our prompt_result belongs to the previous turn.
    let prompted = false;
    for (;;) {
      const s = await next();
      if (s.type === "prompt-result" && s.id !== id) continue;
      if (s.type === "prompt-result" && s.status === "error") { status = "infra_error"; detail = s.error?.message ?? "prompt error"; return false; }
      if (s.type === "prompt-result") prompted = true;
      if (s.type === "settled" && s.by === "session_settled" && !prompted) continue;
      if (s.type === "settled" || (s.type === "prompt-result" && s.sessionSettled)) {
        if (lastAssistant?.stopReason === "error") { status = "infra_error"; detail = lastAssistant.errorMessage ?? "assistant error"; return false; }
        return true;
      }
      if (s.type === "ui") {
        const { ev } = s;
        if (ev.method === "select" && ev.approval) {
          approvals += 1;
          const planFile = ev.planFilePath?.replace("/home/agent", home).replace(/^\/task/, task);
          const plan = planFile && existsSync(planFile) ? readFileSync(planFile, "utf8") : "";
          responses.push({ at: Date.now(), kind: "plan", text: plan || ev.title });
          snapshot(workspace, join(dir, "snapshots", `before-approval-${approvals}`));
          mark("plan-approved", { n: approvals, title: ev.title.split("\n")[0], planChars: plan.length });
          send({ type: "extension_ui_response", id: ev.id, value: "Approve and execute" });
          continue;
        }
        const text = ev.method === "form" ? formText(ev.html) : [ev.title, ev.message, ...(ev.options ?? []).map((o) => o.label ?? o)].filter(Boolean).join("\n");
        responses.push({ at: Date.now(), kind: "question", text });
        mark("question", { text });
        if (card && simRounds < card.maxRounds) { send({ type: "steer", message: sim(text, "ask-tool") }); continue; }
        status = "stopped_asking";
        return false;
      }
      if (s.type === "rpc-error") { status = "infra_error"; detail = `rpc: ${s.error}`; return false; }
      if (s.type === "timeout") { status = "timeout"; return false; }
      if (s.type === "idle") { status = "infra_error"; detail = "no agent events for 20 minutes"; return false; }
      if (s.type === "exit") { status = "infra_error"; detail = `agent process exited (${s.code})`; return false; }
    }
  }
  async function enterPlanMode() {
    send({ type: "prompt", message: "/plan on" });
    for (;;) {
      const s = await next();
      if (s.type === "local-command") return true;
      if (["exit", "timeout", "idle", "rpc-error"].includes(s.type)) { detail = `plan mode: ${s.type} ${s.error ?? s.code ?? ""}`; return false; }
    }
  }

  const stageResults = [];
  const fresh = listFiles(workspace);
  let alive = true;
  if (bin === "omp") { const s = await next(); if (s.type !== "ready") { status = "infra_error"; detail = `startup: ${s.type} ${s.code ?? ""}`; alive = false; } }
  const messages = prompts(item);
  for (let i = 0; alive && i < messages.length; i++) {
    if (planMode && !(await enterPlanMode())) { status = "infra_error"; detail ??= "could not enter plan mode"; break; }
    const before = listFiles(workspace);
    mark("prompt", { stage: i + 1 });
    alive = await converse(messages[i]);
    while (alive && card && simRounds < card.maxRounds && !prodChanged(item, workspace, fresh)) {
      alive = await converse(sim(responses.filter((r) => r.kind === "text").at(-1)?.text ?? "", "chat"));
    }
    mark("stage-end", { stage: i + 1 });
    if (messages.length > 1) {
      snapshot(workspace, join(dir, "snapshots", `stage-${i + 1}`));
      stageResults.push({ stage: i + 1, prodChanged: prodChanged(item, workspace, before), status: alive ? "completed" : status });
    }
  }
  const ended = Date.now();
  spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  if (child.exitCode === null && child.signalCode === null) await new Promise((r) => { child.once("close", r); setTimeout(r, 10_000).unref(); });
  child.stdout.removeAllListeners("data");
  events.end();
  const isCoding = !["read-only-ask", "escalation-feat"].includes(item.mode);
  const changed = prodChanged(item, workspace, fresh);
  if (status === "completed" && isCoding && !changed) status = "stopped_without_code";
  for (const junk of [".omp/natives", ".omp/cache", ".cache", ".npm", ".bun", ".omp/agent/cache"]) rmSync(join(home, junk), { recursive: true, force: true });
  writeFileSync(join(dir, "response.txt"), responses.map((r) => r.text).join("\n\n"));
  return { ...spec, attempt: n, runKey, status, detail, started, ended, wallMs: ended - started, limitMinutes: item.limits.minutes,
    prodChanged: changed, approvals, simRounds, stageResults, timeline, responses };
}

export async function runSpec(spec) {
  const base = runDir(spec);
  const final = join(base, "result.json");
  if (existsSync(final)) return JSON.parse(readFileSync(final, "utf8"));
  mkdirSync(base, { recursive: true });
  // A directory without attempt.json was cut off by a runner restart: keep it as evidence, do not count it.
  for (const d of readdirSync(base)) if (/^attempt-\d+$/.test(d) && !existsSync(join(base, d, "attempt.json"))) renameSync(join(base, d), join(base, `interrupted-${Date.now()}`));
  let n = readdirSync(base).filter((d) => /^(attempt|interrupted|account-error)-/.test(d)).length;
  let failures = readdirSync(base).filter((d) => d.startsWith("attempt-")).length;
  for (;;) {
    n += 1;
    const dir = join(base, `attempt-${n}`);
    mkdirSync(dir);
    const res = await attempt(spec, dir, n);
    writeFileSync(join(dir, "attempt.json"), JSON.stringify(res, null, 2));
    if (res.status === "infra_error") {
      console.log(`${new Date().toISOString()} INFRA ${spec.id} #${n}: ${res.detail}`);
      if (ACCOUNT_ERROR_RE.test(res.detail ?? "")) {
        halted = res.detail;
        renameSync(dir, join(base, `account-error-${Date.now()}`));
        return res;
      }
      failures += 1;
      if (failures < MAX_INFRA_ATTEMPTS) continue;
    }
    writeFileSync(final, JSON.stringify(res, null, 2));
    return res;
  }
}

if (process.argv[1] === import.meta.filename) {
  const opt = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1].split(",") : undefined; };
  const specs = matrix({ tasks: opt("tasks"), agents: opt("agents"), arms: opt("arms"), models: opt("models") });
  const jobs = Number(opt("jobs")?.[0] ?? 4);
  const todo = specs.filter((s) => !existsSync(join(runDir(s), "result.json")));
  console.log(`${specs.length} runs, ${todo.length} to do, ${jobs} parallel -> ${OUT}`);
  await Promise.all(Array.from({ length: jobs }, async () => {
    for (let spec; !halted && (spec = todo.shift());) {
      try {
        const r = await runSpec(spec);
        console.log(`${new Date().toISOString()} ${r.status} ${spec.id} ${(r.wallMs / 60000).toFixed(1)}min`);
      } catch (err) { console.log(`${new Date().toISOString()} RUNNER-ERROR ${spec.id}: ${err.stack}`); }
    }
  }));  if (halted) { console.error(`HALTED, rerun the same command to resume: ${halted}`); process.exitCode = 3; }
}
