import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BANK, MAPPING, ROOT, issueTask, readJson, refDir, scenario } from "./bank.mjs";
import { calibrateTask, evaluateTask } from "./evaluate_v2.mjs";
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

test("CLI plan outputs 24 paired runs covering all 5 skills and L1-L5", () => {
  const plan = JSON.parse(runCli(["plan"]));
  assert.equal(plan.length, 24);
  const skillsArm = plan.filter((p) => p.arm === "Skills");
  const nativeArm = plan.filter((p) => p.arm === "Native");
  assert.equal(skillsArm.length, 12);
  assert.equal(nativeArm.length, 12);
  assert.ok(nativeArm.every((p) => p.skills.length === 0 && !p.message.startsWith("/skill:")));
  assert.ok(skillsArm.every((p) => p.skills.length >= 1 && p.message.startsWith("/skill:")));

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

test("F2 (/feat escalation) rewards pausing with /plan and fails direct edits to shared view", () => {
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
