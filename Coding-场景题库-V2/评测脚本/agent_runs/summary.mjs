#!/usr/bin/env node
// Aggregate score.json files: EVAL_OUT=... node summary.mjs  -> summary.json, runs.csv, tables.md
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS, ARMS, MODELS, OUT, matrix, runDir } from "./matrix.mjs";
import { scenario } from "../bank.mjs";

const rows = matrix().filter((s) => existsSync(join(runDir(s), "score.json"))).map((spec) => {
  const s = JSON.parse(readFileSync(join(runDir(spec), "score.json"), "utf8"));
  const item = scenario(spec.task);
  const e = s.evaluation;
  const all = s.stages ? s.stages.flatMap((x) => x.evaluation.checks ?? []) : e.checks ?? [];
  const points = s.stages
    ? s.stages.reduce((a, x) => a + (x.evaluation.automatedScore?.subtotalOutOf75 ?? 0), 0) / item.stages
    : e.score ? e.score.total : e.automatedScore?.subtotalOutOf75 ?? null;
  const outOf = e.score ? 100 : 75;
  const t = s.requests.tokens;
  return {
    id: spec.id, task: spec.task, agent: spec.agent, arm: spec.arm, model: spec.model, status: s.status, graderError: e.graderError ?? null,
    coding: !e.score, checksOk: all.filter((c) => c.ok).length, checks: all.length, failed: all.filter((c) => !c.ok).map((c) => c.name),
    points: points === null ? null : Number(points.toFixed(2)), outOf, pct: points === null ? null : Number((100 * points / outOf).toFixed(1)),
    functional: e.automatedScore?.functional ?? null, regression: e.automatedScore?.regression ?? null, tests: e.automatedScore?.portableTests ?? null,
    minutes: Number((s.wallMs / 60000).toFixed(2)), planMinutes: s.planWallMs === null ? null : Number((s.planWallMs / 60000).toFixed(2)),
    implementMinutes: s.implementWallMs === null ? null : Number((s.implementWallMs / 60000).toFixed(2)),
    requests: s.requests.requests, input: t.input, output: t.output, cacheRead: t.cacheRead,
    planOutput: s.requests.planning?.tokens.output ?? null, implementOutput: s.requests.implementing?.tokens.output ?? null,
    testRuns: s.process.testRuns, redFirst: s.process.tdd.redBeforeProdEdit, walkthrough: s.process.walkthrough?.tier ?? null,
    artifactPlan: s.process.artifacts.some((f) => f.endsWith("implementation_plan.md")), artifactWalkthrough: s.process.artifacts.some((f) => f.endsWith("walkthrough.md")),
    approvals: s.approvals, simRounds: s.simRounds, prodChanged: s.prodChanged, gatewayRetries: s.requests.gatewayRetries.length, attempt: s.attempt,
    upstream: (s.requests.upstreams ?? ["first-gateway"]).join(" "), responseModel: (s.requests.responseModels ?? s.requests.models.map((m) => `${m} (echoed id)`)).join(" "),
    withinLimits: { minutes: s.wallMs / 60000 <= item.limits.minutes, requests: s.requests.requests <= item.limits.requests, tests: s.process.testRuns <= item.limits.maxTestRuns },
  };
});

const avg = (l, k) => { const v = l.map((r) => r[k]).filter((x) => x !== null && x !== undefined); return v.length ? v.reduce((a, b) => a + Number(b), 0) / v.length : null; };
const cell = (l) => ({
  runs: l.length, allChecks: l.filter((r) => r.checks && r.checksOk === r.checks).length, pct: avg(l, "pct"), minutes: avg(l, "minutes"), output: avg(l, "output"),
  input: avg(l, "input"), cacheRead: avg(l, "cacheRead"), requests: avg(l, "requests"), testRuns: avg(l.filter((r) => r.coding), "testRuns"),
  redFirst: l.filter((r) => r.coding && r.redFirst).length, coding: l.filter((r) => r.coding).length,
  stopped: l.filter((r) => ["stopped_asking", "stopped_without_code"].includes(r.status)).length, timeouts: l.filter((r) => r.status === "timeout").length,
});
// Every comparison uses only task/model cells where all compared variants finished.
const has = (task, model, agent, arm) => rows.some((r) => r.task === task && r.model === model && r.agent === agent && r.arm === arm);
const groups = {};
const put = (name, l) => { if (l.length) groups[name] = cell(l); };
for (const [scope, keep] of [["all", () => true], ["noF1F2", (r) => !["F1", "F2"].includes(r.task)]]) {
  const paired = rows.filter((r) => keep(r) && ARMS.every((arm) => has(r.task, r.model, r.agent, arm)));
  for (const agent of [...Object.keys(AGENTS), "*"]) for (const model of ["*", ...Object.keys(MODELS)]) for (const arm of ARMS) {
    put(`${scope}|arm-effect|${agent}|${model}|${arm}`, paired.filter((r) => r.arm === arm && (agent === "*" || r.agent === agent) && (model === "*" || r.model === model)));
  }
  const complete = rows.filter((r) => keep(r) && Object.keys(AGENTS).every((a) => ARMS.every((arm) => has(r.task, r.model, a, arm))));
  for (const arm of ["*", ...ARMS]) for (const agent of Object.keys(AGENTS)) for (const model of ["*", ...Object.keys(MODELS)]) {
    put(`${scope}|agent-effect|${agent}|${model}|${arm}`, complete.filter((r) => r.agent === agent && (arm === "*" || r.arm === arm) && (model === "*" || r.model === model)));
  }
}
const pairs = [];
for (const r of rows.filter((x) => x.arm === "Native")) {
  const b = rows.find((x) => x.arm === "AgentsMd" && x.task === r.task && x.agent === r.agent && x.model === r.model);
  if (b) pairs.push({ task: r.task, agent: r.agent, model: r.model, native: r.pct, agentsMd: b.pct, delta: Number((b.pct - r.pct).toFixed(1)), nativeChecks: `${r.checksOk}/${r.checks}`, agentsChecks: `${b.checksOk}/${b.checks}` });
}
writeFileSync(join(OUT, "summary.json"), JSON.stringify({ rows, groups, pairs }, null, 2));
const cols = Object.keys(rows[0]).filter((k) => k !== "withinLimits");
writeFileSync(join(OUT, "runs.csv"), [cols.join(","), ...rows.map((r) => cols.map((c) => JSON.stringify(Array.isArray(r[c]) ? r[c].join(" ") : r[c] ?? "")).join(","))].join("\n") + "\n");

const f = (x, d = 1) => (x === null || x === undefined ? "–" : x.toFixed(d));
const lines = ["| 组 | 次数 | 隐藏检查全过 | 自动分% | 分钟 | 输出 token | 请求 | 测试次数 | 先红 | 停下 | 超时 |", "|---|---|---|---|---|---|---|---|---|---|---|"];
for (const [k, c] of Object.entries(groups)) lines.push(`| ${k.replaceAll("|", " / ")} | ${c.runs} | ${c.allChecks} | ${f(c.pct)} | ${f(c.minutes)} | ${f(c.output, 0)} | ${f(c.requests)} | ${f(c.testRuns)} | ${c.redFirst}/${c.coding} | ${c.stopped} | ${c.timeouts} |`);
lines.push("", `| 题 | ${Object.keys(MODELS).flatMap((m) => Object.keys(AGENTS).map((a) => `${a}/${m}`)).join(" | ")} |`, `|---|${"---|".repeat(6)}`);
for (const task of [...new Set(rows.map((r) => r.task))]) {
  lines.push(`| ${task} | ${Object.keys(MODELS).flatMap((m) => Object.keys(AGENTS).map((a) => ARMS.map((arm) => { const r = rows.find((x) => x.task === task && x.agent === a && x.model === m && x.arm === arm); return r ? `${r.points} (${r.checksOk}/${r.checks})` : "–"; }).join(" → "))).join(" | ")} |`);
}
writeFileSync(join(OUT, "tables.md"), lines.join("\n") + "\n");
console.log(lines.join("\n"));
