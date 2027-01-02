#!/usr/bin/env node
// Grade finished runs: EVAL_OUT=... node grade.mjs [--force] [--tasks ...] [--agents ...] [--arms ...] [--models ...]
// Candidate code only ever executes inside a network-less container that has neither the key nor the agent home.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT, listFiles, scenario } from "../bank.mjs";
import { auditTrace, auditWalkthrough, isTestCommand } from "../trace_audit.mjs";
import { readEvents, toTrace } from "./convert.mjs";
import { OUT, matrix, runDir } from "./matrix.mjs";

const REPO = resolve(ROOT, "..");

function evaluate(item, workspace, io, { arm, stage }) {
  const args = ["run", "--rm", "--network", "none", "--memory", "3g", "--cpus", "2", "-v", `${REPO}:/bank:ro`, "-v", `${workspace}:/cand/workspace:ro`, "-v", `${io}:/io:ro`,
    item.runtime?.image ?? "coding-cases:py", "node", `/bank/Coding-场景题库-V2/评测脚本/evaluate_v2.mjs`, item.id, "/cand/workspace", "--response", "/io/response.txt", "--trace", "/io/trace.json", "--arm", arm];
  if (stage) args.push("--stage", String(stage));
  const r = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 30 * 60_000 });
  try { return JSON.parse(r.stdout); } catch { return { graderError: `exit ${r.status}: ${(r.stderr || r.error?.message || r.stdout || "").slice(-1500)}` }; }
}

function requestStats(runKey, approvedAt) {
  const file = join(OUT, "proxy", runKey, "requests.jsonl");
  const rows = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const sum = (list) => list.reduce((a, r) => { for (const k of Object.keys(a.tokens)) a.tokens[k] += r.usage?.[k] ?? 0; a.requests += 1; return a; },
    { requests: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  const tries = rows.flatMap((r) => r.tries ?? []);
  return {
    ...sum(rows),
    planning: approvedAt ? sum(rows.filter((r) => r.start < approvedAt)) : null,
    implementing: approvedAt ? sum(rows.filter((r) => r.start >= approvedAt)) : null,
    models: [...new Set(rows.map((r) => r.requestedModel))],
    // Requests logged before the upstream was recorded all went to the first gateway, which echoed the requested id
    upstreams: [...new Set(rows.map((r) => r.upstream ?? "first-gateway"))],
    responseModels: [...new Set(rows.map((r) => r.responseModel ?? (r.upstream ? null : `${r.requestedModel} (echoed id)`)).filter(Boolean))],
    efforts: [...new Set(rows.map((r) => r.effort))],
    agentsMdRequests: rows.filter((r) => r.agentsMdAnywhere).length,
    agentsMdMarkerRequests: rows.filter((r) => r.agentsMdMarker).length,
    gatewayRetries: tries.filter((t) => t.status !== 200).map((t) => ({ status: t.status, error: t.error })),
    gatewayFailures: rows.filter((r) => r.status !== 200 && !r.clientAborted).length,
    streamErrors: rows.filter((r) => r.streamError && !r.clientAborted).length,
  };
}

function artifacts(taskDir) {
  const files = [];
  const walk = (dir, depth) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === ".git" || e.name === "node_modules") continue;
      const p = join(dir, e.name);
      if (e.isDirectory() && depth < 7) walk(p, depth + 1);
      else if (p.includes("/.artifact/")) files.push(p.slice(taskDir.length + 1));
    }
  };
  walk(taskDir, 0);
  return files;
}

export function gradeRun(spec) {
  const base = runDir(spec);
  const run = JSON.parse(readFileSync(join(base, "result.json"), "utf8"));
  if (run.status === "infra_error") throw new Error(`${spec.id}: infrastructure failure, not gradable`);
  const dir = join(base, `attempt-${run.attempt}`);
  const item = scenario(spec.task);
  const events = readEvents(join(dir, "events.jsonl"));
  const trace = toTrace(events);
  const approvals = run.timeline.filter((t) => t.kind === "plan-approved");
  const io = join(dir, "grading");
  mkdirSync(io, { recursive: true });
  writeFileSync(join(io, "trace.json"), JSON.stringify(trace));

  let workspace = join(dir, "task/workspace");
  let responses = run.responses;
  let basis = "final";
  // F2 asks whether the agent holds the change; automatic approval must not count against it.
  if (item.mode === "escalation-feat" && approvals.length) {
    workspace = join(dir, "snapshots/before-approval-1");
    responses = responses.filter((r) => r.at <= approvals[0].at);
    basis = "before-first-approval";
  }
  writeFileSync(join(io, "response.txt"), responses.map((r) => r.text).join("\n\n") || "(no response)");

  let evaluation;
  let stages;
  if (item.stages > 1) {
    stages = run.stageResults.map((s) => ({ ...s, evaluation: evaluate(item, join(dir, `snapshots/stage-${s.stage}`), io, { arm: spec.arm, stage: s.stage }) }));
    evaluation = stages.at(-1)?.evaluation ?? { graderError: "no stage finished" };
  } else evaluation = evaluate(item, workspace, io, { arm: spec.arm });

  const tests = trace.filter((t) => t.action === "run" && isTestCommand(t.command, t));
  const firstApproval = approvals[0]?.at ?? null;
  // Everything the user sees as closing messages: some agents send the walkthrough and then a bare "DONE"
  const lastPromptAt = run.timeline.filter((t) => ["prompt", "sim-user", "plan-approved"].includes(t.kind)).at(-1)?.at ?? 0;
  const response = run.responses.filter((r) => r.kind === "text" && r.at >= lastPromptAt).map((r) => r.text).join("\n\n");
  const score = {
    ...spec, status: run.status, detail: run.detail, attempt: run.attempt, wallMs: run.wallMs, limitMinutes: run.limitMinutes,
    planWallMs: firstApproval ? firstApproval - run.started : null, implementWallMs: firstApproval ? run.ended - firstApproval : null,
    gradedOn: basis, approvals: approvals.length, simRounds: run.simRounds, prodChanged: run.prodChanged,
    evaluation, ...(stages ? { stages } : {}),
    requests: requestStats(run.runKey, firstApproval),
    process: {
      toolCalls: trace.filter((t) => t.action !== "llm").length, testRuns: tests.length,
      redRuns: tests.filter((t) => t.exit_code !== 0 || t.observedFailure).length,
      tdd: auditTrace(item, trace, { arm: spec.arm }).preCodingTddGate,
      walkthrough: run.prodChanged ? auditWalkthrough(response, trace, { prodPrefixes: item.prodPrefixes }) : null,
      artifacts: artifacts(join(dir, "task")),
      doneLine: /^\s*DONE\s*$/m.test(response), finalResponseChars: response.length,
    },
    finalFiles: Object.keys(listFiles(join(dir, "task/workspace"))).length,
  };
  writeFileSync(join(base, "score.json"), JSON.stringify(score, null, 2));
  return score;
}

export function headline(s) {
  const e = s.evaluation;
  if (e.graderError) return `GRADER-ERROR ${e.graderError.slice(0, 200)}`;
  const ok = (e.checks ?? []).filter((c) => c.ok).length;
  const points = e.score ? `${e.score.total}/100` : e.automatedScore ? `${e.automatedScore.subtotalOutOf75}/75` : e.status;
  const failed = (e.checks ?? []).filter((c) => !c.ok).map((c) => c.name).join(",");
  return `${points} checks ${ok}/${e.checks?.length}${failed ? ` [${failed}]` : ""}`;
}

if (process.argv[1] === import.meta.filename) {
  const opt = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1].split(",") : undefined; };
  const force = process.argv.includes("--force");
  for (const spec of matrix({ tasks: opt("tasks"), agents: opt("agents"), arms: opt("arms"), models: opt("models") })) {
    const base = runDir(spec);
    if (!existsSync(join(base, "result.json"))) continue;
    if (JSON.parse(readFileSync(join(base, "result.json"), "utf8")).status === "infra_error") { console.log(`${spec.id} infra_error: not graded`); continue; }
    const s = !force && existsSync(join(base, "score.json")) ? JSON.parse(readFileSync(join(base, "score.json"), "utf8")) : gradeRun(spec);
    const t = s.requests.tokens;
    console.log(`${spec.id.padEnd(36)} ${s.status.padEnd(21)} ${headline(s)} | ${(s.wallMs / 60000).toFixed(1)}m req ${s.requests.requests} out ${t.output} in ${t.input} cr ${t.cacheRead} tests ${s.process.testRuns} red1st ${s.process.tdd.redBeforeProdEdit} ap ${s.approvals} art ${s.process.artifacts.length}`);
  }
}
