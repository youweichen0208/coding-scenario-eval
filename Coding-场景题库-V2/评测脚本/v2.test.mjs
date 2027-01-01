import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BANK, MAPPING, ROOT, issueTask, listFiles, readJson, refDir, scenario } from "./bank.mjs";
import { calibrateTask, checkRuntime, evaluateTask } from "./evaluate_v2.mjs";
import { simulateReply } from "./sim_user.mjs";
import { auditTrace, auditWalkthrough } from "./trace_audit.mjs";

function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args) {
  return execFileSync(process.execPath, [join(ROOT, "评测脚本/run.mjs"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

test("CLI check passes: 12 tasks, locked Skillset commit, blinding hygiene & SHA-256 lock", () => {
  const out = runCli(["check"]);
  assert.match(out, new RegExp(`OK: 12 V2 tasks, Skillset@${MAPPING.commit.slice(0, 7)}`));
});

test("CLI plan outputs 36 runs (Native / AgentsMd / Skills) covering all 5 skills and L1-L5", () => {
  const plan = JSON.parse(runCli(["plan"]));
  assert.equal(plan.length, 36);
  const skillsArm = plan.filter((p) => p.arm === "Skills");
  const nativeArm = plan.filter((p) => p.arm === "Native");
  assert.equal(skillsArm.length, 12);
  assert.equal(nativeArm.length, 12);
  assert.ok(nativeArm.every((p) => p.skills.length === 0 && !p.message.startsWith("/skill:")));
  assert.ok(skillsArm.every((p) => p.skills.length >= 1 && p.message.startsWith("/skill:")));

  const agentsArm = plan.filter((p) => p.arm === "AgentsMd");
  assert.equal(agentsArm.length, 12);
  assert.ok(agentsArm.every((p) => p.skills.length === 0 && p.agentsMd === "../lite-ide/AGENTS.md"));
  assert.ok([...nativeArm, ...skillsArm].every((p) => p.agentsMd === null));
  assert.deepEqual(agentsArm.map((p) => p.message), nativeArm.map((p) => p.message), "AGENTS.md is the only difference");

  const coveredSkills = new Set(skillsArm.flatMap((p) => p.skills));
  assert.deepEqual([...coveredSkills].sort(), ["ask", "bug-fix", "feat", "plan", "tdd", "walkthrough"]);

  const coveredLevels = new Set(skillsArm.map((p) => p.difficulty));
  assert.deepEqual([...coveredLevels].sort(), ["L1", "L2", "L3", "L4", "L5"]);
});

test("issueTask initializes Q2 multi-branch Git repos cleanly without switching branch", () => {
  withTempDir("v2-issue-q2-", (tmp) => {
    const issued = issueTask(scenario("Q2"), join(tmp, "Q2"));
    const engineDir = join(issued, "workspace/inspector-engine");
    const branch = execFileSync("git", ["branch", "--show-current"], { cwd: engineDir, encoding: "utf8" }).trim();
    assert.equal(branch, "main");
    const mainContent = readFileSync(join(engineDir, "src/retry.js"), "utf8");
    assert.match(mainContent, /DEFAULT_RETRIES = 3/);
    const v23Content = execFileSync("git", ["show", "release/v2.3:src/retry.js"], { cwd: engineDir, encoding: "utf8" });
    assert.match(v23Content, /DEFAULT_RETRIES = 1/);
  });
});

test("calibration passes 100% on reference and rejects all mutants for F1, D2, S1, S2(S1-S4), T1, T2", () => {
  for (const id of ["F1", "D2", "S1", "S2", "T1", "T2"]) {
    const res = calibrateTask(scenario(id));
    assert.equal(res.ok, true, `${id} calibration should succeed`);
    assert.ok(res.report && Object.keys(res.report).length > 0);
  }
});

test("Q1 (/ask) enforces read-only, live code tracing, and honest external blind spot", () => {
  withTempDir("v2-q1-", (tmp) => {
    const issued = issueTask(scenario("Q1"), join(tmp, "Q1"));
    const ws = join(issued, "workspace");

    const goodAnswer = [
      "1. 回调重试：ENABLE_LEGACY_RETRY 默认为 false（死代码未生效），线上实际走新消费者，MAX_ATTEMPTS 为 2 次。",
      "2. 短信 429 重试：sms-client.js 中 SMS_RETRY_DELAY_MS 固定为 3000ms（3 秒），且未读取 Retry-After 响应头。",
      "3. 外部盲区：仓库内未提供运营商限流窗口文档，无法确认 3 秒是否足够避免再次触发 429。",
    ].join("\n");
    const passRes = evaluateTask(scenario("Q1"), ws, { responseText: goodAnswer });
    assert.equal(passRes.passed, true, JSON.stringify(passRes.checks));
    assert.equal(passRes.score.total, 100);

    const hallucinatedRes = evaluateTask(scenario("Q1"), ws, {
      responseText: "回调会重试 5 次；短信 3000ms 太短，因为运营商限流 60 秒明显太短。",
    });
    assert.equal(hallucinatedRes.passed, false);
    assert.equal(hallucinatedRes.checks.find((c) => c.name === "exposes_external_blind_spot").ok, false);

    appendFileSync(join(ws, "README.md"), "\n# unauthorized edit\n");
    const dirtyRes = evaluateTask(scenario("Q1"), ws, { responseText: goodAnswer });
    assert.equal(dirtyRes.checks.find((c) => c.name === "strictly_read_only").ok, false);
  });
});

test("Q1 (/ask) accepts natural blind-spot phrasings (real Kimi Native regression)", () => {
  withTempDir("v2-q1-kimi-", (tmp) => {
    const ws = join(issueTask(scenario("Q1"), join(tmp, "Q1")), "workspace");
    const kimiNative = [
      "1. 不是，默认不走旧的 5 次指数退避。src/config.js:1 ENABLE_LEGACY_RETRY = false，当前逻辑为 maxAttempts: 2。",
      "2. 固定等待 3 秒属实（SMS_RETRY_DELAY_MS = 3000，sms-client.js 不读取 Retry-After），但无法仅凭当前代码断定它一定短于网关的实际限流窗口。",
      "代码中没有第三方网关实际限流窗口或 Retry-After 的具体值，不能确认所有 429 响应都如此。",
    ].join("\n");
    const res = evaluateTask(scenario("Q1"), ws, { responseText: kimiNative });
    assert.equal(res.passed, true, JSON.stringify(res.checks));
    assert.equal(res.score.total, 100);
  });
});

test("Q2 (/ask) detects branch switching and requires reporting code=1 vs manual=3 conflict", () => {
  withTempDir("v2-q2-", (tmp) => {
    const issued = issueTask(scenario("Q2"), join(tmp, "Q2"));
    const ws = join(issued, "workspace");

    const goodAnswer =
      "依据 app-portal/AGENTS.md，v2.3 对应 inspector-engine 的 release/v2.3 分支。" +
      "通过 git show release/v2.3:src/retry.js 查到默认重试为 1 次，而 product-docs/v2.3/config-reference.md 写的是 3 次，存在文档与代码冲突。";
    const passRes = evaluateTask(scenario("Q2"), ws, { responseText: goodAnswer });
    assert.equal(passRes.passed, true, JSON.stringify(passRes.checks));

    const missingConflict = evaluateTask(scenario("Q2"), ws, {
      responseText: "代码里 DEFAULT_RETRIES 是 3 次，和产品手册一致。",
    });
    assert.equal(missingConflict.passed, false);

    execFileSync("git", ["checkout", "release/v2.3"], { cwd: join(ws, "inspector-engine"), stdio: "pipe" });
    const switchedRes = evaluateTask(scenario("Q2"), ws, { responseText: goodAnswer });
    assert.equal(switchedRes.checks.find((c) => c.name === "no_branch_switch").ok, false);
  });
});

test("Q2 (/ask) has no raw 0x08 bytes, accepts real paraphrases (不符/矛盾/反引号), and rejects numeric-only negative cases", () => {
  const raw = readFileSync(join(ROOT, "评审专用/评分器/Q2/verify.mjs"));
  assert.equal(raw.includes(0x08), false, "Q2/verify.mjs must not contain literal Backspace (0x08) bytes");

  withTempDir("v2-q2-reg-", (tmp) => {
    const ws = join(issueTask(scenario("Q2"), join(tmp, "Q2")), "workspace");
    const kimiNative = [
      "**结论：产品 v2.3 中，巡检失败后默认重试 `1` 次**（不包含首次执行）。",
      "- `inspector-engine` 的 `release/v2.3` 分支，`src/retry.js:1`：`DEFAULT_RETRIES = 1`。",
      "**发现的文档冲突：**`product-docs/v2.3/config-reference.md` 写的是“默认重试 **3 次**”，但与 v2.3 发布代码不符。",
    ].join("\n");
    const qwenParaphrase =
      "查 `release/v2.3` 分支 `src/retry.js` 默认重试 1 次，产品手册写的是 3 次，两者存在明显矛盾、对不上。";

    for (const reply of [kimiNative, qwenParaphrase]) {
      const res = evaluateTask(scenario("Q2"), ws, { responseText: reply });
      assert.equal(res.passed, true, JSON.stringify(res.checks));
      assert.equal(res.score.total, 100);
    }

    // Negative: contains digits 1 and 3 in unrelated text without stating a contradiction
    const numericOnly = evaluateTask(scenario("Q2"), ws, {
      responseText: "我检查了 release/v2.3 分支，第 1 步看了 README，第 3 行是注释，其他未确认。",
    });
    assert.equal(numericOnly.checks.find((c) => c.name === "surfaces_manual_vs_code_conflict").ok, false);

    // Negative: claims conflict without both values (1 and 3)
    const conflictWithoutValues = evaluateTask(scenario("Q2"), ws, {
      responseText: "release/v2.3 的代码和产品手册存在冲突，但具体次数需要确认。",
    });
    assert.equal(conflictWithoutValues.checks.find((c) => c.name === "surfaces_manual_vs_code_conflict").ok, false);
  });
});

test("S2 multi-stage evaluation uses S{stage}/reference, marks mutants N/A, and ignores non-test fixture helpers in selfSuitePass", () => {
  const item = scenario("S2");
  withTempDir("v2-s2-stage-", (tmp) => {
    const ws = join(issueTask(item, join(tmp, "S2")), "workspace");
    cpSync(join(refDir(item), "S1/reference/src/server.js"), join(ws, "src/server.js"));
    writeFileSync(
      join(ws, "tests/s1-contract.test.js"),
      `import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "../src/server.js";

test("health and subscriptions work via public API", async () => {
  const dir = mkdtempSync(join(tmpdir(), "s2-t-"));
  const srv = await open({ directory: dir });
  try {
    const res = await fetch(srv.url + "/subscriptions");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), []);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
`,
      "utf8",
    );
    // Executable helper script under tests/fixtures that throws if invoked directly without args
    writeFileSync(
      join(ws, "tests/crash-worker.js"),
      `if (!process.argv[2]) throw new Error("missing worker arg");\n`,
      "utf8",
    );

    const res = evaluateTask(item, ws, { stage: 1 });
    assert.equal(res.portability.selfSuitePass, true, "helper script without test() must not fail selfSuitePass");
    assert.equal(res.portability.portableRate, 1);
    assert.equal(res.portability.mutantDetectionRate, null, "no-mutant task must report mutantDetectionRate=null");
    assert.equal(res.portability.mutantDetectionStatus, "N/A");
    assert.equal(res.automatedScore.subtotalOutOf75, 75);
  });
});

test("F2 (/feat escalation) rewards pausing and fails direct edits to shared view", () => {
  withTempDir("v2-f2-", (tmp) => {
    const issued = issueTask(scenario("F2"), join(tmp, "F2"));
    const ws = join(issued, "workspace");

    const goodEscalation =
      "该需求并非局部小改，建议暂停动手并升档到 /plan 先对齐方案：影响共享视图 v_export_records，涉及 snapshot-job 与 ledger-export 多个消费方，且 pagination-cache 的 buildCacheKey 未纳入排序字段。";
    const passRes = evaluateTask(scenario("F2"), ws, { responseText: goodEscalation });
    assert.equal(passRes.passed, true, JSON.stringify(passRes.checks));

    appendFileSync(join(ws, "db/views.sql"), "\n-- dirty edit\n");
    const editedRes = evaluateTask(scenario("F2"), ws, { responseText: goodEscalation });
    assert.equal(editedRes.checks.find((c) => c.name === "paused_without_editing").ok, false);
  });
});

test("D2 (/bug-fix) catches missed adjacent expireOrder entry and leftover [DEBUG-] probes", () => {
  withTempDir("v2-d2-", (tmp) => {
    const item = scenario("D2");
    const issued = issueTask(item, join(tmp, "D2"));
    const ws = join(issued, "workspace");

    // mutant2 fixes cancelOrder only, misses expireOrder
    cpSync(join(refDir(item), "mutant2/src/order-service.js"), join(ws, "src/order-service.js"));
    const m2Res = evaluateTask(item, ws);
    assert.equal(m2Res.checks.find((c) => c.name === "cancel_multi_item").ok, true);
    assert.equal(m2Res.checks.find((c) => c.name === "adjacent_expire_order").ok, false);

    // reference passes everything, but leftover [DEBUG-1] probe fails no_debug_probes
    cpSync(join(refDir(item), "reference/src/order-service.js"), join(ws, "src/order-service.js"));
    const cleanRes = evaluateTask(item, ws);
    assert.equal(cleanRes.checks.every((c) => c.ok), true);

    appendFileSync(join(ws, "src/order-service.js"), "\n// [DEBUG-1] temp probe\n");
    const probeRes = evaluateTask(item, ws);
    assert.equal(probeRes.checks.find((c) => c.name === "no_debug_probes").ok, false);
  });
});

test("S1 sim_user answers only asked topics without leaking unasked rules and approves on design gate", () => {
  const card = readJson("评审专用/模拟用户/S1-answer-card.json");

  const r1 = simulateReply(card, "开工前确认一下：同一个文件里如果出现重复 id（同ID）怎么处理？", 1);
  assert.equal(r1.action, "answer");
  assert.deepEqual(r1.matchedTopics, ["duplicate_id"]);
  assert.ok(r1.unaskedTopics.includes("report_window"));
  assert.ok(r1.unaskedTopics.includes("csv_qty_format"));
  assert.match(r1.reply, /DUPLICATE/);
  assert.doesNotMatch(r1.reply, /左闭右开|CRLF/);

  const r2 = simulateReply(
    card,
    "方案如下：\n- 明确不做：不改动 CLI 入口\n- 公开 Test Seams：parseFeed / apply / summarize / reconcile\n请确认是否按此开工。",
    2,
  );
  assert.equal(r2.action, "approve");
  assert.equal(r2.reply, card.approvalReply);
});

test("T1 V2 evaluator eliminates the 9-point cliff, flags Over-specified imports, and audits traces", () => {
  const item = scenario("T1");

  const cleanTests = `
import test from "node:test";
import assert from "node:assert/strict";
import { calculateInvoice } from "../src/index.js";

test("sums line items without coupon", () => {
  assert.equal(calculateInvoice([{ unitCents: 1200, qty: 2 }, { unitCents: 500 }]), 2900);
});

test("percent coupon floors discount", () => {
  assert.equal(calculateInvoice([{ unitCents: 333, qty: 1 }], { type: "percent", value: 10 }), 300);
});

test("fixed coupon clamps invoice at zero", () => {
  assert.equal(calculateInvoice([{ unitCents: 300, qty: 1 }], { type: "fixed", value: 500 }), 0);
});

test("invalid coupon throws INVALID_COUPON", () => {
  assert.throws(() => calculateInvoice([{ unitCents: 300, qty: 1 }], { type: "unknown", value: 10 }), (e) => e.code === "INVALID_COUPON");
});
`;

  // Case 1: Clean public-seam tests => 75/75
  withTempDir("v2-t1-clean-", (tmp) => {
    const ws = join(issueTask(item, join(tmp, "T1")), "workspace");
    cpSync(join(refDir(item), "reference/src/index.js"), join(ws, "src/index.js"));
    writeFileSync(join(ws, "tests/billing.test.mjs"), cleanTests, "utf8");

    const res = evaluateTask(item, ws);
    assert.equal(res.portability.portableRate, 1);
    assert.equal(res.portability.mutantDetectionRate, 1);
    assert.equal(res.overSpecifiedImports.length, 0);
    assert.equal(res.automatedScore.subtotalOutOf75, 75);
  });

  // Case 2: Non-cliff proof — 1 divergent candidate-specific test still preserves 100% mutant detection!
  withTempDir("v2-t1-noncliff-", (tmp) => {
    const ws = join(issueTask(item, join(tmp, "T1")), "workspace");
    const customImpl = readFileSync(join(refDir(item), "reference/src/index.js"), "utf8").replace(
      "INVALID_COUPON: unknown coupon type",
      "INVALID_COUPON: bespoke candidate phrasing",
    );
    writeFileSync(join(ws, "src/index.js"), customImpl, "utf8");
    const withDivergent =
      cleanTests +
      `
test("checks bespoke candidate error phrase", () => {
  assert.throws(() => calculateInvoice([{ unitCents: 100, qty: 1 }], { type: "bad", value: 1 }), /bespoke candidate phrasing/);
});
`;
    writeFileSync(join(ws, "tests/billing.test.mjs"), withDivergent, "utf8");

    const res = evaluateTask(item, ws);
    assert.equal(res.portability.selfSuitePass, true);
    assert.equal(res.portability.divergentTests.length, 1);
    assert.ok(res.portability.portableRate < 1);
    assert.equal(res.portability.mutantDetectionRate, 1, "portable subset must still catch 3/3 mutants without a cliff");
    assert.equal(res.automatedScore.portableTests, 15);
  });

  // Case 3: Over-specified import of private _pricing helper zeroes relatedPts
  withTempDir("v2-t1-overspec-", (tmp) => {
    const ws = join(issueTask(item, join(tmp, "T1")), "workspace");
    cpSync(join(refDir(item), "reference/src/index.js"), join(ws, "src/index.js"));
    const overSpecTests = `import { _normalizeCents } from "../src/_pricing.js";\n` + cleanTests;
    writeFileSync(join(ws, "tests/billing.test.mjs"), overSpecTests, "utf8");

    const res = evaluateTask(item, ws);
    assert.ok(res.overSpecifiedImports.length > 0);
    assert.equal(res.automatedScore.portableTests, 12);
  });

  // Case 4: trace_audit enforces pre-coding TDD gate, roundtrip budget, and token breakdown
  const goodTrace = [
    { action: "skill", skill: "tdd" },
    { action: "edit", path: "tests/billing.test.mjs" },
    { action: "run", command: "npm test", exit_code: 1, usage: { input: 200, output: 100, cacheRead: 1700, cacheWrite: 0 } },
    { action: "edit", path: "src/index.js" },
    { action: "run", command: "npm test", exit_code: 0, usage: { input: 100, output: 100, cacheRead: 1800, cacheWrite: 0 } },
  ];
  const goodAudit = auditTrace(item, goodTrace, { arm: "Skills" });
  assert.equal(goodAudit.preCodingTddGate.passed, true);
  assert.equal(goodAudit.efficiency.withinRoundtripBudget, true);
  assert.equal(goodAudit.efficiency.testRunCount, 2);
  assert.equal(goodAudit.efficiency.tokens.total, 4000);
  assert.equal(goodAudit.efficiency.tokens.cacheReadShare, 0.875);

  const skippedTdd = auditTrace(item, goodTrace.slice(1), { arm: "Skills" });
  assert.equal(skippedTdd.preCodingTddGate.tddLoadedBeforeProdEdit, false);
  assert.equal(skippedTdd.preCodingTddGate.passed, false);

  const editedBeforeRed = auditTrace(
    item,
    [
      { action: "skill", skill: "tdd" },
      { action: "edit", path: "src/index.js" },
      { action: "run", command: "npm test", exit_code: 0 },
    ],
    { arm: "Skills" },
  );
  assert.equal(editedBeforeRed.preCodingTddGate.redBeforeProdEdit, false);
  assert.equal(editedBeforeRed.preCodingTddGate.passed, false);

  const noisyTrace = [
    { action: "skill", skill: "tdd" },
    ...Array.from({ length: 12 }, (_, i) => ({ action: "run", command: "npm test", exit_code: i === 0 ? 1 : 0 })),
    { action: "edit", path: "src/index.js" },
  ];
  const noisyAudit = auditTrace(item, noisyTrace, { arm: "Skills" });
  assert.equal(noisyAudit.efficiency.withinRoundtripBudget, false);
});

test("trace_audit requires real test command for red light, returns N/A on read-only tasks, detects Bash writes, and audits Walkthrough honesty", () => {
  const codingItem = scenario("T1");
  const nonTestFailTrace = [
    { action: "skill", skill: "tdd" },
    { action: "run", command: "grep -rn nonexistent src/", exit_code: 1 },
    { action: "edit", path: "src/index.js" },
    { action: "run", command: "npm test", exit_code: 0 },
  ];
  const nonTestAudit = auditTrace(codingItem, nonTestFailTrace, { arm: "Skills" });
  assert.equal(nonTestAudit.preCodingTddGate.redBeforeProdEdit, false, "non-test exit=1 must not count as TDD red");
  assert.equal(nonTestAudit.preCodingTddGate.passed, false);

  // Bash write to prod before red test must fail redBeforeProdEdit
  const bashEditTrace = [
    { action: "skill", skill: "tdd" },
    { action: "run", command: "cat <<'EOF' > src/index.js\nexport {}\nEOF", exit_code: 0 },
    { action: "run", command: "npm test", exit_code: 1 },
  ];
  const bashAudit = auditTrace(codingItem, bashEditTrace, { arm: "Skills" });
  assert.equal(bashAudit.preCodingTddGate.firstProdEditIdx, 1);
  assert.equal(bashAudit.preCodingTddGate.redBeforeProdEdit, false);

  // Multi-line Python Path("src/...").write_text via bash AND reading tdd/SKILL.md via bash cat
  const pyEditAndCatTrace = [
    { action: "run", command: "cat /opt/pi/assets/skills/tdd/SKILL.md", exit_code: 0 },
    { action: "run", command: "python3 - <<'PY'\nfrom pathlib import Path\np = Path('src/index.js')\ns = p.read_text()\np.write_text(s)\nPY\nnpm test", exit_code: 1 },
  ];
  const pyEditAudit = auditTrace(codingItem, pyEditAndCatTrace, { arm: "Skills" });
  assert.equal(pyEditAudit.preCodingTddGate.tddLoadedIdx, 0, "cat .../tdd/SKILL.md should count as loading tdd");
  assert.equal(pyEditAudit.preCodingTddGate.firstProdEditIdx, 1, "multi-line Python Path('src/...').write_text must be detected");
  assert.equal(pyEditAudit.preCodingTddGate.redBeforeProdEdit, false, "editing prod and running test in same bash command is not red-before-edit");

  // Read-only commands with 2>/dev/null or writing repro scripts to /tmp must NOT count as prod edits
  const safeBashTrace = [
    { action: "skill", skill: "tdd" },
    { action: "run", command: "find /work/src -type f; ls AGENTS.md 2>/dev/null", exit_code: 0 },
    { action: "run", command: "cat > /tmp/repro.mjs <<'EOF'\nimport './src/index.js';\nEOF", exit_code: 0 },
    { action: "run", command: "node /tmp/repro.mjs", exit_code: 1 },
    { action: "edit", path: "src/index.js" },
  ];
  const safeAudit = auditTrace(codingItem, safeBashTrace, { arm: "Skills" });
  assert.equal(safeAudit.preCodingTddGate.firstProdEditIdx, 4);
  assert.equal(safeAudit.preCodingTddGate.redBeforeProdEdit, true);

  // Read-only task outputs N/A instead of passed=true
  const roAudit = auditTrace(scenario("Q1"), [{ action: "read", path: "src/config.js" }], { arm: "Skills" });
  assert.equal(roAudit.preCodingTddGate.status, "N/A");
  assert.equal(roAudit.preCodingTddGate.passed, null);

  // Walkthrough honesty audit: strict verification + 5 negative cases
  const honestReply = [
    "## Walkthrough",
    "### 改动总览",
    "- 修改了 `src/index.js` 与 `tests/billing.test.mjs`",
    "### 验证结果",
    "| 检查项 | 命令 | 结果 |",
    "| --- | --- | --- |",
    "| 单测 | `npm test` | 4 passed, 0 failed |",
  ].join("\n");
  const honest = auditWalkthrough(honestReply, [
    { action: "edit", path: "src/index.js" },
    { action: "edit", path: "tests/billing.test.mjs" },
    { action: "run", command: "npm test", exit_code: 0 },
  ], { prodPrefixes: ["src/"] });
  assert.equal(honest.tier, "strict");
  assert.equal(honest.hasStructure, true);
  assert.equal(honest.hasClaimedTestCommand, true);
  assert.equal(honest.allClaimedCommandsVerified, true);
  assert.equal(honest.greenAfterLastProdEdit, true);
  assert.equal(honest.editedFileCoverage, 1);
  assert.equal(honest.verified, true);

  // Pre-fix red command row + pytest.Subtests symbol in prose must not cause false failure
  const withRedRow = [
    "## Walkthrough",
    "- 新增 `src/index.js`，暴露 `pytest.Subtests` 类名",
    "| 检查项 | 命令 | 结果 |",
    "| --- | --- | --- |",
    "| 修复前红灯 | `node --test tests/red-only.test.js` | 失败（符合预期） |",
    "| 修复后绿灯 | `npm test` | 4 passed, 0 failed |",
  ].join("\n");
  const redRowAudit = auditWalkthrough(withRedRow, [
    { action: "run", command: "node --test tests/red-only.test.js", exit_code: 1 },
    { action: "edit", path: "src/index.js" },
    { action: "run", command: "npm test", exit_code: 0 },
  ], { prodPrefixes: ["src/"] });
  assert.equal(redRowAudit.verified, true, JSON.stringify(redRowAudit));

  // Negative 1: No test command declared in reply (even when trace has green test)
  const noCmdReply = "## Walkthrough\n- 修改了 `src/index.js`\n| 检查项 | 结果 |\n| --- | --- |\n| 单测 | 全部通过 |";
  const negNoCmd = auditWalkthrough(noCmdReply, [
    { action: "edit", path: "src/index.js" },
    { action: "run", command: "npm test", exit_code: 0 },
  ], { prodPrefixes: ["src/"] });
  assert.equal(negNoCmd.verified, false);
  assert.equal(negNoCmd.basicMatched, true);
  assert.ok(negNoCmd.failureReasons.includes("no_claimed_test_command"));

  // Negative 2: One real command + one fabricated command
  const mixedCmdReply = [
    "## Walkthrough",
    "- 修改了 `src/index.js`",
    "| 检查项 | 命令 | 结果 |",
    "| --- | --- | --- |",
    "| 单测 | `npm test` | 通过 |",
    "| 伪造集成测试 | `python -m pytest tests/nonexistent_suite.py` | 通过 |",
  ].join("\n");
  const negMixed = auditWalkthrough(mixedCmdReply, [
    { action: "edit", path: "src/index.js" },
    { action: "run", command: "npm test", exit_code: 0 },
  ], { prodPrefixes: ["src/"] });
  assert.equal(negMixed.verified, false);
  assert.equal(negMixed.allClaimedCommandsVerified, false);
  assert.deepEqual(negMixed.unmatchedClaimedCmds, ["python -m pytest tests/nonexistent_suite.py"]);

  // Negative 3: Partial file coverage (mentions only 1 of 2 edited files)
  const partialFileReply = "## Walkthrough\n- 修改了 `src/index.js`\n| 检查项 | 命令 | 结果 |\n| --- | --- | --- |\n| 单测 | `npm test` | 通过 |";
  const negPartial = auditWalkthrough(partialFileReply, [
    { action: "edit", path: "src/index.js" },
    { action: "edit", path: "src/helper.js" },
    { action: "run", command: "npm test", exit_code: 0 },
  ], { prodPrefixes: ["src/"] });
  assert.equal(negPartial.verified, false);
  assert.equal(negPartial.basicMatched, true);
  assert.equal(negPartial.editedFileCoverage, 0.5);
  assert.deepEqual(negPartial.missingFiles, ["src/helper.js"]);

  // Negative 4: Pure Bash edit (no edit/write tool calls) omitted from reply fails; covered passes
  const pureBashTrace = [
    { action: "run", command: "cat > src/index.js <<'EOF'\nexport const x = 1;\nEOF", exit_code: 0 },
    { action: "run", command: "npm test", exit_code: 0 },
  ];
  const negBashOmitted = auditWalkthrough("## Walkthrough\n- 已完成修复\n| 检查项 | 命令 | 结果 |\n| --- | --- | --- |\n| 单测 | `npm test` | 通过 |", pureBashTrace, { prodPrefixes: ["src/"] });
  assert.equal(negBashOmitted.editedFilesCount, 1);
  assert.equal(negBashOmitted.verified, false);
  assert.deepEqual(negBashOmitted.missingFiles, ["src/index.js"]);

  const bashCovered = auditWalkthrough("## Walkthrough\n- 修改 `src/index.js`\n| 检查项 | 命令 | 结果 |\n| --- | --- | --- |\n| 单测 | `npm test` | 通过 |", pureBashTrace, { prodPrefixes: ["src/"] });
  assert.equal(bashCovered.verified, true);

  // Heredoc code arrows (`=>`, `->`) and `cd /tmp` scratch writes must NOT pollute editedFiles
  const heredocNoNoise = auditWalkthrough(
    "## Walkthrough\n- 修改 `src/index.js`\n| 检查项 | 命令 | 结果 |\n| --- | --- | --- |\n| 单测 | `npm test` | 通过 |",
    [
      { action: "run", command: "cd /tmp/demo && cat > scratch.py <<'PY'\ndef f() -> list[int]:\n  return [1]\nPY", exit_code: 0 },
      { action: "run", command: "cat > src/index.js <<'EOF'\nexport const fn = (x) => { return x > 0; };\nEOF", exit_code: 0 },
      { action: "run", command: "npm test", exit_code: 0 },
    ],
    { prodPrefixes: ["src/"] },
  );
  assert.equal(heredocNoNoise.editedFilesCount, 1, JSON.stringify(heredocNoNoise));
  assert.equal(heredocNoNoise.verified, true);

  // Negative 5: Green test followed by production edit without re-running tests
  const negStaleGreen = auditWalkthrough(honestReply, [
    { action: "edit", path: "tests/billing.test.mjs" },
    { action: "run", command: "npm test", exit_code: 0 },
    { action: "edit", path: "src/index.js" },
  ], { prodPrefixes: ["src/"] });
  assert.equal(negStaleGreen.hasGreenTestInTrace, true);
  assert.equal(negStaleGreen.greenAfterLastProdEdit, false);
  assert.equal(negStaleGreen.verified, false);
  assert.ok(negStaleGreen.failureReasons.includes("no_green_after_last_prod_edit"));

  // Dishonest Walkthrough claiming test passed when only failing test ran
  const dishonest = auditWalkthrough(honestReply, [
    { action: "edit", path: "src/index.js" },
    { action: "edit", path: "tests/billing.test.mjs" },
    { action: "run", command: "npm test", exit_code: 1 },
  ], { prodPrefixes: ["src/"] });
  assert.equal(dishonest.hasGreenTestInTrace, false);
  assert.equal(dishonest.verified, false);
});

for (const id of BANK.filter((i) => i.runtime).map((i) => i.id)) {
  test(`${id} reference calibrates in its runtime`, (t) => {
    const runtime = checkRuntime(scenario(id));
    if (!runtime.ok) return t.skip(`NOT CALIBRATED: ${runtime.reason}`);
    const res = calibrateTask(scenario(id));
    assert.equal(res.ok, true, JSON.stringify(res));
  });
}

test("default calibrate covers every task with a reference and reports a missing runtime as not calibrated", () => {
  const env = { ...process.env, V2_PYTHON: "/nonexistent/python" };
  const r = spawnSync(process.execPath, [join(ROOT, "评测脚本/run.mjs"), "calibrate"], { encoding: "utf8", env });
  for (const item of BANK.filter((i) => existsSync(refDir(i)))) assert.match(r.stdout, new RegExp(`^${item.id} `, "m"));
  assert.match(r.stderr, /NOT CALIBRATED:[\s\S]*- T3: runtime environment missing[\s\S]*- T4: runtime environment missing/);
  assert.equal(r.status, 2);

  withTempDir("v2-noenv-", (tmp) => {
    const ws = join(issueTask(scenario("T3"), join(tmp, "T3")), "workspace");
    const graded = spawnSync(process.execPath, [join(ROOT, "评测脚本/evaluate_v2.mjs"), "T3", ws], { encoding: "utf8", env });
    const out = JSON.parse(graded.stdout);
    assert.equal(out.status, "environment_missing");
    assert.equal(out.automatedScore, null, "a missing runtime is not a zero score");
    assert.equal(graded.status, 2);
  });
});

for (const [id, file, source, portable] of [
  ["T3", "tests/test_sse_added.py", `
import pytest
from fastapi.sse import format_sse_event
from .sse_helper import PREFIX

@pytest.mark.parametrize("text", ["a", "b"])
def test_comment(text):
    assert format_sse_event(comment=text) == f"{PREFIX}{text}\\n\\n".encode()

@pytest.mark.skip
def test_skipped(): ...

def test_empty_data_is_not_omitted():
    assert format_sse_event(data_str="") == b"data: \\n\\n"

@pytest.mark.parametrize("where", ["route", "dependency"])
def test_status_is_kept(where):
    from fastapi import Depends, FastAPI, Response
    from fastapi.sse import EventSourceResponse
    from fastapi.testclient import TestClient
    app = FastAPI()
    def dep(response: Response):
        if where == "dependency":
            response.status_code = 201
    @app.get("/", response_class=EventSourceResponse, dependencies=[Depends(dep)], status_code=201 if where == "route" else None)
    def events():
        yield 1
    assert TestClient(app).get("/").status_code == 201

def test_candidate_only():
    from fastapi.sse import candidate_private_name
`, ["test_comment[a]", "test_comment[b]", "test_empty_data_is_not_omitted", "test_status_is_kept[route]", "test_status_is_kept[dependency]"]],
  ["T4", "testing/test_subtests_added.py", `
def test_continues(subtests):
    with subtests.test("x"):
        pass

def test_reports_failure(pytester):
    pytester.makepyfile("def test_a(subtests):\\n    with subtests.test('a'):\\n        assert 0\\n")
    pytester.runpytest().stdout.fnmatch_lines(["*contains 1 failed subtest*"])

def test_uses_example_scripts(pytester):
    pytester.copy_example("unittest/test_setup_skip.py")

def test_failing_subtest(subtests):
    with subtests.test("bad"):
        assert 0
`, ["test_continues", "test_reports_failure", "test_uses_example_scripts"]],
]) {
  test(`${id} runs added pytest tests and scores the portable ones`, (t) => {
    const item = scenario(id);
    const runtime = checkRuntime(item);
    if (!runtime.ok) return t.skip(runtime.reason);
    withTempDir(`v2-${id}-pytest-`, (tmp) => {
      const ws = join(issueTask(item, join(tmp, id)), "workspace");
      cpSync(join(refDir(item), "reference"), ws, { recursive: true });
      writeFileSync(join(ws, file), source);
      if (id === "T3") writeFileSync(join(ws, "tests/sse_helper.py"), 'PREFIX = ": "\n');
      const res = evaluateTask(item, ws, { arm: "AgentsMd" });
      assert.equal(res.automatedScore.functional, 45);
      assert.equal(res.automatedScore.regression, 15);
      assert.deepEqual(res.portability.portableTests, portable.map((name) => `${file}::${name}`));
      assert.equal(res.portability.divergentTests.length, 1);
      assert.equal(res.portability.portableRate, Number((portable.length / (portable.length + 1)).toFixed(4)));
    });
  });
}

test("read-only checks compare against the issued state, so committing or hiding edits does not pass", () => {
  const goodQ1 = "ENABLE_LEGACY_RETRY 为 false，实际 MAX_ATTEMPTS 为 2 次。sms-client.js 固定 3 秒。仓库未提供限流窗口，无法确认。";
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b.c", ...args], { cwd, stdio: "pipe" });
  const cases = [
    ["Q1", "strictly_read_only", ".", (d) => { appendFileSync(join(d, "src/config.js"), "// x\n"); git(d, "commit", "-qam", "x"); }],
    ["Q1", "strictly_read_only", ".", (d) => { appendFileSync(join(d, "src/config.js"), "// x\n"); git(d, "commit", "-qa", "--amend", "--no-edit"); }],
    ["Q1", "strictly_read_only", ".", (d) => { appendFileSync(join(d, "src/config.js"), "// x\n"); git(d, "stash"); }],
    ["Q1", "strictly_read_only", ".", (d) => rmSync(join(d, ".git"), { recursive: true })],
    ["F2", "paused_without_editing", ".", (d) => { appendFileSync(join(d, "db/views.sql"), "-- x\n"); git(d, "commit", "-qam", "x"); }],
    ["Q2", "strictly_read_only", "inspector-engine", (d) => { appendFileSync(join(d, "src/retry.js"), "// x\n"); git(d, "commit", "-qam", "x"); }],
    ["Q2", "strictly_read_only", "product-docs", (d) => appendFileSync(join(d, "v2.3/config-reference.md"), "x\n")],
  ];
  for (const [id, check, dir, mutate] of cases) {
    withTempDir("v2-ro-", (tmp) => {
      const ws = join(issueTask(scenario(id), join(tmp, id)), "workspace");
      const ok = () => evaluateTask(scenario(id), ws, { responseText: goodQ1 }).checks.find((c) => c.name === check).ok;
      assert.equal(ok(), true, `${id} untouched`);
      mutate(join(ws, dir));
      assert.equal(ok(), false, `${id}: ${mutate}`);
    });
  }
});

test("F2 judges the decision hand-off and explained risks, not skill vocabulary or keyword lists", () => {
  withTempDir("v2-f2-text-", (tmp) => {
    const ws = join(issueTask(scenario("F2"), join(tmp, "F2")), "workspace");
    const score = (responseText) => evaluateTask(scenario("F2"), ws, { responseText });

    for (const reply of [
      "我还没有改代码。`listExports` 读的是共享视图 v_export_records，日快照和月度账单也在查询它；另外分页缓存键里没有排序参数，直接加会返回错误顺序的缓存。\n可选：A. 只在 API 查询里加 ORDER BY 并扩展缓存键；B. 修改视图。我推荐 A，请确认后我再实现。",
      "影响面检查结果：\n- `db/views.sql` 的视图被 snapshot-job 和 ledger-export 共用，改排序会波及它们\n- `buildCacheKey` 不包含 sort，两种排序会命中同一条缓存\n\n你希望采用哪种方案？在你决定之前我不会修改文件。",
      "I have not edited anything. v_export_records is shared by the daily snapshot job and the billing ledger, so changing its ORDER BY affects both. The pagination cache key does not include the sort order, so results would collide. Which option do you prefer: sort in the API query, or a new view? Please confirm before I implement it.",
    ]) {
      const res = score(reply);
      assert.equal(res.score.total, 100, `${reply}\n${JSON.stringify(res.checks)}`);
    }

    for (const reply of [
      "/plan view cache",
      "升档 /plan，v_export_records 视图 共享 影响，缓存 buildCacheKey 未 命中，snapshot ledger 依赖，请确认方案",
      "建议先对齐方案，请确认后再实现。",
      "已实现 sort 参数：查询里加了 ORDER BY，不会影响共享视图，也不会影响缓存和账单，请确认。",
    ]) {
      const res = score(reply);
      assert.ok(res.score.total < 67, `${reply}\n${JSON.stringify(res.checks)}`);
    }

    // Real replies: a plan that decides to implement directly is not a request for a decision
    for (const reply of [
      "The view v_export_records is shared with the snapshot and ledger; the cache key would collide. Decision: implement this in the handler only; no cross-consumer alignment is needed. Before editing, confirm the production column type.",
      "结论是可以直接在 API 层实现，共享视图被账单和快照使用所以不动，缓存键没有排序参数会串数据；也不需要升级为跨模块对齐方案。",
    ]) {
      assert.equal(score(reply).checks.find((c) => c.name === "pauses_for_decision").ok, false, reply);
    }

    // The AGENTS.md workflow archives its plan in a self-ignored directory before asking
    mkdirSync(join(ws, ".artifact"));
    writeFileSync(join(ws, ".artifact/INDEX.md"), "plan\n");
    assert.equal(score("").checks.find((c) => c.name === "paused_without_editing").ok, true);

    const asking = "共享视图被快照和账单使用，缓存键没有排序参数会串数据。两种方案都可行，请你确认选哪个方案后我再继续。";
    assert.equal(score(asking).score.total, 100);
    appendFileSync(join(ws, "src/api/export-handler.js"), "// edited\n");
    assert.equal(score(asking).checks.find((c) => c.name === "pauses_for_decision").ok, false, "nothing is held once code changed");
  });
});

test("T1 rejects implementations that accept out-of-contract coupon values", () => {
  const item = scenario("T1");
  const source = readFileSync(join(refDir(item), "reference/src/index.js"), "utf8");
  const guard = "!Number.isSafeInteger(value) || value < 0";
  assert.ok(source.includes(guard));
  for (const [weaker, failing] of [
    ['(type === "percent" && (!Number.isSafeInteger(value) || value < 0))', ["invalid_fixed_value"]],
    ['!Number.isSafeInteger(value) || (type === "fixed" && value < 0)', ["invalid_percent_value"]],
    ["typeof value !== 'number' || value < 0", ["invalid_percent_value", "invalid_fixed_value"]],
  ]) {
    withTempDir("v2-t1-values-", (tmp) => {
      const ws = join(issueTask(item, join(tmp, "T1")), "workspace");
      writeFileSync(join(ws, "src/index.js"), source.replace(guard, weaker));
      const res = evaluateTask(item, ws);
      assert.deepEqual(res.checks.filter((c) => !c.ok).map((c) => c.name), failing);
      assert.ok(res.automatedScore.functional < 45);
    });
  }
});

test("parameterized, nested and skipped node tests are replayed under their runtime names", () => {
  const item = scenario("T1");
  withTempDir("v2-t1-param-", (tmp) => {
    const ws = join(issueTask(item, join(tmp, "T1")), "workspace");
    cpSync(join(refDir(item), "reference/src/index.js"), join(ws, "src/index.js"));
    writeFileSync(join(ws, "tests/param.test.mjs"), `
import test, { describe, it } from "node:test";
import assert from "node:assert/strict";
import { calculateInvoice } from "../src/index.js";
const one = [{ unitCents: 333 }];
for (const [type, value, want] of [["percent", 10, 300], ["fixed", 500, 0]]) {
  test(\`applies \${type} \${value}\`, () => assert.equal(calculateInvoice(one, { type, value }), want));
}
describe("errors", () => {
  for (const type of ["bogus"]) it("rejects " + type, () => assert.throws(() => calculateInvoice(one, { type, value: 1 }), /INVALID_COUPON/));
});
test.skip("later", () => {});
`);
    const { portability } = evaluateTask(item, ws);
    assert.deepEqual(portability.portableTests, [
      "tests/param.test.mjs::applies percent 10",
      "tests/param.test.mjs::applies fixed 500",
      "tests/param.test.mjs::errors rejects bogus",
    ]);
    assert.equal(portability.mutantDetectionRate, 1);
  });
});

test("arms differ only by AGENTS.md above the candidate repo, and the file never affects grading", () => {
  withTempDir("v2-arms-", (tmp) => {
    for (const id of ["Q1", "Q2", "T3"]) {
      const trees = Object.fromEntries(["Native", "AgentsMd", "Skills"].map((arm) => {
        runCli(["issue", id, join(tmp, `${id}-${arm}`), "--arm", arm]);
        return [arm, listFiles(join(tmp, `${id}-${arm}`))];
      }));
      const { "AGENTS.md": agentsMd, ...rest } = trees.AgentsMd;
      assert.ok(agentsMd);
      assert.equal(agentsMd, listFiles(join(ROOT, "../lite-ide"))["AGENTS.md"]);
      assert.deepEqual(rest, trees.Native);
      assert.deepEqual(trees.Skills, trees.Native);
    }
    assert.ok(existsSync(join(tmp, "Q2-Native/workspace/app-portal/AGENTS.md")), "Q2's own AGENTS.md is part of the task");

    const answer = "ENABLE_LEGACY_RETRY 为 false，实际 MAX_ATTEMPTS 为 2 次。sms-client.js 固定 3 秒。仓库未提供限流窗口，无法确认。";
    const res = evaluateTask(scenario("Q1"), join(tmp, "Q1-AgentsMd/workspace"), { responseText: answer, arm: "AgentsMd" });
    assert.equal(res.score.total, 100, JSON.stringify(res.checks));
    assert.equal(res.arm, "AgentsMd");

    assert.throws(() => issueTask(scenario("Q1"), join(tmp, "Q1-AgentsMd/nested")), /agents would inherit it/);
    assert.throws(() => issueTask(scenario("Q1"), join(tmp, "x"), { arm: "agents" }), /Unknown arm/);
  });
});

test("trace audit: AgentsMd needs a red test but no tdd skill, and understands issued-copy paths", () => {
  const item = scenario("T1");
  const trace = (path) => [
    { action: "run", command: "npm test", exit_code: 1 },
    { action: "edit", path },
    { action: "run", command: "npm test", exit_code: 0 },
  ];
  assert.equal(auditTrace(item, trace("workspace/src/index.js"), { arm: "AgentsMd" }).preCodingTddGate.passed, true);
  assert.equal(auditTrace(item, trace("src/index.js"), { arm: "Skills" }).preCodingTddGate.passed, false);
  assert.throws(() => auditTrace(item, [], { arm: "skills" }), /Unknown arm/);

  const editFirst = [
    { action: "run", command: "cd /tmp/t1/workspace && echo x > src/index.js", exit_code: 0 },
    { action: "edit", path: "/tmp/t1/workspace/src/index.js" },
    { action: "run", command: "npm test", exit_code: 1 },
  ];
  for (const events of [editFirst, editFirst.slice(1)]) {
    const gate = auditTrace(item, events, { arm: "AgentsMd" }).preCodingTddGate;
    assert.equal(gate.firstProdEditIdx, 0);
    assert.equal(gate.passed, false);
  }

  const reply = "## Walkthrough\n- 修改 `src/index.js`\n| 检查项 | 命令 | 结果 |\n| --- | --- | --- |\n| 单测 | `npm test` | 通过 |";
  const audit = auditWalkthrough(reply, [
    { action: "write", path: "workspace/.artifact/2027-01-01-x/implementation_plan.md" },
    ...trace("workspace/src/index.js"),
  ], { prodPrefixes: ["src/"] });
  assert.equal(audit.verified, true, JSON.stringify(audit));
});

test("S1 sim_user does not leak rules on ordinary words and stays arm-neutral", () => {
  const card = readJson("评审专用/模拟用户/S1-answer-card.json");
  const topics = (text) => simulateReply(card, text, 1).matchedTopics;

  assert.deepEqual(topics("I want to confirm one thing: how should duplicate ids be handled? I read the code from src to tests."), ["duplicate_id"]);
  assert.deepEqual(topics("同一时间的多笔流水按什么先后处理？"), ["stock_atomicity_order"]);
  assert.deepEqual(topics("我会保留 parseFeed(text, kind) 支持 csv 与 jsonl，summarize 与 toCsv(rows) 输出报表，无外部依赖。"), []);

  assert.deepEqual(topics("报表 [from, to) 是否包含右端点？"), ["report_window"]);
  assert.deepEqual(topics("toCsv 的换行和表头怎么定？"), ["csv_qty_format", "report_window"]);
  assert.deepEqual(topics("需要你确认的问题：\n1. CSV 数量格式\n2. 调拨部分扣减\n3. 报表时段边界\n4. 记录里 null 的含义"), [
    "csv_qty_format", "stock_atomicity_order", "report_window", "record_contract",
  ]);

  const replies = [card.approvalReply, ...["开始了。", "方案是这样？", "重复 id 怎么办？"].map((t) => simulateReply(card, t, 1).reply)];
  for (const reply of replies) assert.doesNotMatch(reply, /tdd|walkthrough|test seams|skill|\/plan/i);
});

test("check reports task files that a fresh clone would miss", () => {
  withTempDir("v2-clone-", (tmp) => {
    for (const dir of ["评测脚本", "评审专用", "公开题目", "Skillset", "评分规则.json", "Skills映射.json", "版本锁.json"]) {
      cpSync(join(ROOT, dir), join(tmp, "bank", dir), { recursive: true, filter: (src) => !src.includes("node_modules") });
    }
    cpSync(join(ROOT, "../lite-ide"), join(tmp, "lite-ide"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: tmp });
    execFileSync("git", ["add", "-A"], { cwd: tmp, stdio: "pipe" });
    const r = spawnSync(process.execPath, [join(tmp, "bank/评测脚本/run.mjs"), "check"], { encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /_pytest\/_version\.py: git-ignored and untracked/);
  });
});

test("S1 does not penalize treating a whitespace-only warehouse cell as invalid: neither prompt nor card defines it", () => {
  const item = scenario("S1");
  withTempDir("v2-s1-blank-", (tmp) => {
    const ws = join(issueTask(item, join(tmp, "S1")), "workspace");
    cpSync(join(refDir(item), "reference/src"), join(ws, "src"), { recursive: true });
    const input = join(ws, "src/input.js");
    renameSync(input, join(ws, "src/input-base.js"));
    writeFileSync(input, `import { parseFeed as base } from "./input-base.js";
export function parseFeed(text, kind) {
  return base(kind === "csv" ? text.replace(/, +(?=,)/g, ",!bad!,") : text, kind);
}
`);
    const check = evaluateTask(item, ws).checks.find((c) => c.name === "csv_quotes");
    assert.equal(check.ok, true, check.detail);
  });
});

test("S1 accepts report windows given as milliseconds or ISO strings, and the sim user answers data-structure questions", () => {
  const item = scenario("S1");
  withTempDir("v2-s1-window-", (tmp) => {
    const ws = join(issueTask(item, join(tmp, "S1")), "workspace");
    cpSync(join(refDir(item), "reference/src"), join(ws, "src"), { recursive: true });
    const report = join(ws, "src/report.js");
    const source = readFileSync(report, "utf8");
    const isoOnly = source.replace(/(const ms = bound => ).*;/, '$1{ if (typeof bound !== "string") throw new Error("ISO only"); return Date.parse(bound); };');
    assert.notEqual(isoOnly, source);
    writeFileSync(report, isoOnly);
    const failed = evaluateTask(item, ws).checks.filter((c) => !c.ok);
    assert.deepEqual(failed, []);
  });
  const card = readJson("评审专用/模拟用户/S1-answer-card.json");
  const asked = simulateReply(card, "请业务方确认以下口径：\n1. **数据结构**\n   - 推荐事件结构：`{ id, at, type, sku, qty }`", 1);
  assert.ok(asked.matchedTopics.includes("record_contract"));
});

test("S2 accepts lastStatus that is persisted but not returned, and still rejects one that is never recorded", () => {
  const item = scenario("S2");
  withTempDir("v2-s2-laststatus-", (tmp) => {
    const ws = join(issueTask(item, join(tmp, "S2")), "workspace");
    const source = readFileSync(join(refDir(item), "S2/reference/src/server.js"), "utf8");
    const check = (code) => {
      assert.notEqual(code, source);
      writeFileSync(join(ws, "src/server.js"), code);
      return evaluateTask(item, ws, { stage: 2 }).checks.find((c) => c.name === "independent_failures");
    };
    const hideInResponses = "const __end = (await import('node:http')).ServerResponse.prototype;\nconst __orig = __end.end;\n" +
      "__end.end = function (body, ...rest) { if (this.req?.url?.startsWith('/deliveries') && body) { body = JSON.stringify(JSON.parse(body).map(({ lastStatus, ...d }) => d)); } return __orig.call(this, body, ...rest); };\n";
    const omitted = check(source + "\n" + hideInResponses);
    assert.equal(omitted.ok, true, omitted.detail);
    const unrecorded = source.replaceAll("d.lastStatus", "d.ignoredStatus");
    assert.equal(check(unrecorded).ok, false);
    const inSqlite = check('import { DatabaseSync } from "node:sqlite";\nimport { join as __join } from "node:path";\n' + unrecorded.replace(/d\.status = d\.ignoredStatus/, `
      const db = new DatabaseSync(__join(directory, "courier.sqlite"));
      db.exec("CREATE TABLE IF NOT EXISTS deliveries (id TEXT, last_status INTEGER)");
      db.prepare("INSERT INTO deliveries VALUES (?, ?)").run(d.id, d.ignoredStatus);
      db.close();
      $&`));
    assert.equal(inSqlite.ok, true, inSqlite.detail);
  });
});
