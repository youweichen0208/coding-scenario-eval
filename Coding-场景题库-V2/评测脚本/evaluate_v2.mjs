#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, armSpec, graderDir, listFiles, publicDir, refDir, scenario, writeJson } from "./bank.mjs";
import { auditTrace } from "./trace_audit.mjs";

function overlay(fromDir, toDir, relPaths) {
  const names = relPaths ?? Object.keys(listFiles(fromDir));
  for (const rel of names) {
    const src = join(fromDir, rel);
    if (!existsSync(src)) continue;
    const dst = join(toDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isExecutableNodeTestFile(workDir, rel) {
  if (/(?:\.(?:test|spec)\.[cm]?js$)|(?:^|\/)test-[^/]+\.[cm]?js$/i.test(rel)) return true;
  const full = join(workDir, rel);
  if (!existsSync(full)) return false;
  try {
    const src = readFileSync(full, "utf8");
    return /\b(?:test|it|describe)\s*\(/.test(src);
  } catch {
    return false;
  }
}

function cleanChildEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (key.startsWith("NODE_TEST_")) delete env[key];
  }
  return env;
}

const NODE_REPORTER = pathToFileURL(join(import.meta.dirname, "node_test_reporter.mjs")).href;

function parseJsonLines(text) {
  return text.split("\n").filter((line) => line.startsWith("{")).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

function spawnNodeTests(workDir, file, testName) {
  const args = ["--test", `--test-reporter=${NODE_REPORTER}`, "--test-reporter-destination=stdout"];
  if (testName) args.push(`--test-name-pattern=^${escapeRegExp(testName)}$`);
  args.push(file);
  const r = spawnSync(process.execPath, args, {
    cwd: workDir,
    env: cleanChildEnv(),
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const rows = parseJsonLines(r.stdout || "");
  const failures = rows.filter((t) => !t.passed && !t.inactive).map((t) => t.detail).filter(Boolean);
  return { ok: r.status === 0, rows, output: (failures.join("\n") || r.stderr || "").trim().slice(-500) };
}

/** Real tests among reporter rows: no suites, no subtests of a test, no node-synthesized per-file entry. */
function leafTests(rows, file) {
  const suites = new Set(rows.filter((t) => t.suite).map((t) => t.path.join("\0")));
  return rows.filter((t) => {
    if (t.suite || t.name === file) return false;
    return t.path.slice(1).every((_, i) => suites.has(t.path.slice(0, i + 1).join("\0")));
  });
}

const nodeRunner = {
  isExecutable: isExecutableNodeTestFile,

  // Names come from an actual run, so parameterized and nested tests are replayed under the name they really have.
  runFile(workDir, file) {
    const { ok, rows } = spawnNodeTests(workDir, file, null);
    const leaves = leafTests(rows, file);
    if (!leaves.length) return { ok, cases: [{ file, name: null }] };
    const names = new Set(leaves.filter((t) => !t.inactive).map((t) => t.name));
    return { ok, cases: [...names].map((name) => ({ file, name })) };
  },

  *replay(workDir, cases) {
    for (const tc of cases) {
      const { ok, rows, output } = spawnNodeTests(workDir, tc.file, tc.name);
      const executed = tc.name === null || leafTests(rows, tc.file).some((t) => t.name === tc.name && !t.inactive);
      yield { tc, ok: ok && executed, failed: !ok, detail: executed ? output : `test did not run on this implementation. ${output}`.trim() };
    }
  },
};

const PYTHON_CHILD_ENV = { PYTEST_DISABLE_PLUGIN_AUTOLOAD: "1", PYTHONDONTWRITEBYTECODE: "1", PYTEST_ADDOPTS: "" };

function withScratchFile(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(join(dir, "out.jsonl"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function spawnPytest(item, workDir, file) {
  return withScratchFile("v2-pytest-", (outFile) => {
    const args = ["-m", "pytest", "-c", "/dev/null", "--rootdir", workDir, "-q", "-p", "no:cacheprovider",
      "-p", "v2_pytest_report", ...(item.runtime.pytestArgs || []), file];
    const r = spawnSync(pythonRuntime(item).python, args, {
      cwd: workDir,
      env: cleanChildEnv({
        ...PYTHON_CHILD_ENV,
        PYTHONPATH: [join(workDir, item.runtime.pythonPath), workDir, import.meta.dirname].join(delimiter),
        V2_PYTEST_OUT: outFile,
      }),
      encoding: "utf8",
      timeout: 180000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const tests = new Map();
    for (const row of existsSync(outFile) ? parseJsonLines(readFileSync(outFile, "utf8")) : []) {
      // Drop the path part: it depends on how the temp dir resolves (e.g. /tmp vs /private/tmp)
      const name = row.nodeid.slice(row.nodeid.indexOf("::") + 2);
      const t = tests.get(name) ?? { name, passed: false, failed: false, finished: false, detail: "" };
      if (row.outcome === "failed") Object.assign(t, { failed: true, detail: t.detail || row.detail });
      if (row.when === "call" && !row.sub && row.outcome === "passed" && !row.xfail) t.passed = true;
      if (row.when === "teardown") t.finished = true;
      tests.set(name, t);
    }
    return { ok: r.status === 0, empty: r.status === 5, tests, output: `${r.stdout || ""}\n${r.stderr || ""}`.trim().slice(-500) };
  });
}

function pythonRunner(item) {
  return {
    isExecutable: () => true,

    runFile(workDir, file) {
      const { ok, empty, tests } = spawnPytest(item, workDir, file);
      if (empty) return { ok: true, cases: [] };
      if (!tests.size) return { ok, cases: [{ file, name: null }] };
      // Skipped and xfailed tests assert nothing that could be replayed
      const active = [...tests.values()].filter((t) => t.passed || t.failed || !t.finished);
      return { ok, cases: active.map((t) => ({ file, name: t.name })) };
    },

    *replay(workDir, cases) {
      for (const file of new Set(cases.map((tc) => tc.file))) {
        const run = spawnPytest(item, workDir, file);
        for (const tc of cases.filter((c) => c.file === file)) {
          const t = run.tests.get(tc.name) ?? { passed: false, failed: false, finished: false, detail: "" };
          const ok = tc.name === null ? run.ok : t.passed && !t.failed && t.finished;
          yield { tc, ok, failed: tc.name === null ? !run.ok : t.failed, detail: t.detail || run.output };
        }
      }
    },
  };
}

function runnerFor(item) {
  return item.runtime?.kind === "python" ? pythonRunner(item) : nodeRunner;
}

const pythonCache = new Map();

function pythonRuntime(item) {
  if (pythonCache.has(item.id)) return pythonCache.get(item.id);
  const { modules } = item.runtime;
  const program = `import importlib.util as u,sys\nprint(sys.version.split()[0], *[m for m in ${JSON.stringify(modules)} if u.find_spec(m) is None])`;
  let best = { ok: false, missing: ["python3"] };
  for (const python of process.env.V2_PYTHON ? [process.env.V2_PYTHON] : ["python3.12", "python3"]) {
    const r = spawnSync(python, ["-c", program], { encoding: "utf8", env: cleanChildEnv({ PYTHONPATH: "" }), timeout: 30000 });
    if (r.status !== 0) continue;
    const [version, ...missing] = r.stdout.trim().split(" ");
    if (!missing.length) {
      best = { ok: true, python, version };
      break;
    }
    if (!best.version) best = { ok: false, python, version, missing };
  }
  pythonCache.set(item.id, best);
  return best;
}

function nodeDeps(item) {
  const depRoot = join(ROOT, "评审专用/build", item.runtime.deps);
  const names = Object.keys(JSON.parse(readFileSync(join(depRoot, "package.json"), "utf8")).dependencies);
  const unresolvedFrom = (dir) => {
    const req = createRequire(join(dir, "package.json"));
    return names.filter((name) => !req.resolve.paths(name).some((p) => existsSync(join(p, name, "package.json"))));
  };
  return { depRoot, unresolvedFrom };
}

/** Whether this machine can run the task's grader at all, independent of any candidate. */
export function checkRuntime(item) {
  if (!item.runtime) return { ok: true };
  let missing = [];
  if (item.runtime.kind === "python") {
    missing = pythonRuntime(item).missing ?? [];
  } else {
    const { depRoot, unresolvedFrom } = nodeDeps(item);
    missing = unresolvedFrom(tmpdir()).filter((name) => !existsSync(join(depRoot, "node_modules", name, "package.json")));
  }
  if (!missing.length) return { ok: true };
  return {
    ok: false,
    missing,
    reason: `runtime environment missing (${missing.join(", ")}); nothing was graded. Use image ${item.runtime.image} or see 评审专用/build/环境.md`,
  };
}

function linkRuntimeDeps(item, workDir) {
  if (item.runtime?.kind !== "node") return;
  const { depRoot, unresolvedFrom } = nodeDeps(item);
  const installed = join(depRoot, "node_modules");
  if (unresolvedFrom(workDir).length && existsSync(installed) && !existsSync(join(workDir, "node_modules"))) {
    symlinkSync(installed, join(workDir, "node_modules"), "dir");
  }
}

function runJsGraderFile(filePath, workDir, extra = {}) {
  const program = `
    import { verify } from ${JSON.stringify(pathToFileURL(filePath).href)};
    const extra = JSON.parse(process.env.V2_VERIFY_EXTRA || "{}");
    const res = await verify(process.cwd(), { seed: 20261219, stage: 1, ...extra });
    console.log(JSON.stringify(res.checks ?? res));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
    cwd: workDir,
    env: cleanChildEnv({ V2_VERIFY_EXTRA: JSON.stringify(extra) }),
    encoding: "utf8",
    timeout: 60000,
  });
  if (r.status !== 0) {
    return [{ name: "verify_runtime_error", ok: false, detail: (r.stderr || r.stdout || "").trim().slice(-400) }];
  }
  const lastLine = r.stdout.trim().split("\n").at(-1);
  return JSON.parse(lastLine);
}

function runPythonGraderFile(item, filePath, workDir) {
  return withScratchFile("v2-judge-", (outFile) => {
    const r = spawnSync(pythonRuntime(item).python, [filePath], {
      cwd: workDir,
      env: cleanChildEnv({
        ...PYTHON_CHILD_ENV,
        PYTHONPATH: [join(workDir, item.runtime.pythonPath), join(ROOT, "评审专用/评分器")].join(delimiter),
        V2_JUDGE_OUT: outFile,
      }),
      encoding: "utf8",
      timeout: 180000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const [head, ...rows] = existsSync(outFile) ? parseJsonLines(readFileSync(outFile, "utf8")) : [];
    const output = `${r.stderr || r.stdout || r.error?.message || ""}`.trim().slice(-400);
    if (!head?.plan) return [{ name: "verify_runtime_error", ok: false, detail: output }];
    return head.plan.map((planned) =>
      rows.find((row) => row.name === planned.name) ?? { ...planned, ok: false, detail: `grader stopped before this check finished. ${output}` });
  });
}

function runHiddenVerify(item, workDir, extra = {}) {
  const gDir = graderDir(item);
  if (item.runtime?.kind === "python") return runPythonGraderFile(item, join(gDir, "verify.py"), workDir);
  linkRuntimeDeps(item, workDir);
  const verifyPath = join(gDir, "verify.mjs");
  if (!existsSync(verifyPath)) {
    return [{ name: "grader_unavailable", ok: false, detail: `Missing JS grader ${verifyPath}` }];
  }
  const checks = runJsGraderFile(verifyPath, workDir, extra);
  if (item.hasEarlyCloseCheck) {
    const earlyPath = join(gDir, "early-close.mjs");
    if (existsSync(earlyPath)) {
      const earlyChecks = runJsGraderFile(earlyPath, workDir, extra);
      checks.push(...earlyChecks);
    }
  }
  return checks;
}

function scanOverSpecifiedImports(item, candidateDir, testPaths) {
  const forbidden = item.forbiddenTestImports || [];
  if (!forbidden.length) return [];
  const hits = [];
  for (const rel of testPaths) {
    const full = join(candidateDir, rel);
    if (!existsSync(full)) continue;
    const text = readFileSync(full, "utf8");
    for (const token of forbidden) {
      if (text.includes(token)) {
        hits.push({ file: rel, token });
      }
    }
  }
  return hits;
}

function resolveReferenceDir(item, stage) {
  const rRoot = refDir(item);
  if (item.stages && item.stages > 1 && stage) {
    const stageRef = join(rRoot, `S${stage}`, "reference");
    if (existsSync(stageRef)) return stageRef;
  }
  const direct = join(rRoot, "reference");
  return existsSync(direct) ? direct : null;
}

export function evaluatePortableMutants(item, candidateDir, testPaths, { stage, supportPaths = [] } = {}) {
  const baseWs = join(publicDir(item), "workspace");
  const rRoot = refDir(item);
  const referenceDir = resolveReferenceDir(item, stage);
  const mutants = item.mutants || [];
  const hasMutants = mutants.length > 0;

  const runner = runnerFor(item);
  const execTestPaths = testPaths.filter((f) => runner.isExecutable(candidateDir, f));
  if (!execTestPaths.length) {
    return {
      selfSuitePass: false,
      executableTests: [],
      supportTestFiles: [...testPaths],
      totalTests: 0,
      portableTests: [],
      divergentTests: [],
      portableRate: 0,
      mutantDetectionStatus: hasMutants ? "evaluated" : "N/A",
      mutantDetectionRate: hasMutants ? 0 : null,
      detectedMutants: [],
      missedMutants: [...mutants],
    };
  }

  const supportTestFiles = [...testPaths.filter((f) => !execTestPaths.includes(f)), ...supportPaths];
  const tmp = mkdtempSync(join(tmpdir(), "v2-eval-replay-"));
  try {
    // 1. Self-check on candidate (independent of referenceDir existence; runs only executable test files)
    const selfDir = join(tmp, "candidate");
    cpSync(candidateDir, selfDir, { recursive: true });
    linkRuntimeDeps(item, selfDir);
    const selfRuns = execTestPaths.map((f) => runner.runFile(selfDir, f));
    const selfPass = selfRuns.every((r) => r.ok);
    const discovered = selfRuns.flatMap((r) => r.cases);

    if (!referenceDir) {
      return {
        selfSuitePass: selfPass,
        executableTests: execTestPaths,
        supportTestFiles,
        totalTests: discovered.length,
        portableTests: [],
        divergentTests: [],
        portableRate: null,
        mutantDetectionStatus: "N/A",
        mutantDetectionRate: null,
        detectedMutants: [],
        missedMutants: [...mutants],
      };
    }

    // 2. Per-test portability filter on hidden reference (V2: NO all-or-nothing 9-point cliff!)
    // Overlay ALL testPaths (including helpers/fixtures) so imports work, execute only execTestPaths.
    const refWork = join(tmp, "reference");
    cpSync(baseWs, refWork, { recursive: true });
    overlay(referenceDir, refWork);
    overlay(candidateDir, refWork, [...testPaths, ...supportPaths]);
    linkRuntimeDeps(item, refWork);

    const portableTests = [];
    const divergentTests = [];
    for (const { tc, ok, detail } of runner.replay(refWork, discovered)) {
      if (ok) portableTests.push(tc);
      else divergentTests.push({ ...tc, detail });
    }

    const totalTests = portableTests.length + divergentTests.length;
    const portableRate = totalTests > 0 ? portableTests.length / totalTests : 0;

    // 3. Replay ONLY portableTests against each mutant (when mutants exist)
    const detectedMutants = [];
    const missedMutants = [];
    if (hasMutants) {
      for (const mutant of mutants) {
        const mDir = join(rRoot, mutant);
        if (!existsSync(mDir) || portableTests.length === 0) {
          missedMutants.push(mutant);
          continue;
        }
        const mWork = join(tmp, mutant);
        cpSync(baseWs, mWork, { recursive: true });
        overlay(mDir, mWork);
        overlay(candidateDir, mWork, [...testPaths, ...supportPaths]);

        linkRuntimeDeps(item, mWork);

        let caught = false;
        for (const { failed } of runner.replay(mWork, portableTests)) {
          if (failed) {
            caught = true;
            break;
          }
        }
        if (caught) detectedMutants.push(mutant);
        else missedMutants.push(mutant);
      }
    }

    const mutantDetectionRate = hasMutants ? Number((detectedMutants.length / mutants.length).toFixed(4)) : null;

    return {
      selfSuitePass: selfPass,
      executableTests: execTestPaths,
      supportTestFiles,
      totalTests,
      portableTests: portableTests.map((t) => (t.name ? `${t.file}::${t.name}` : t.file)),
      divergentTests: divergentTests.map((t) => ({ test: t.name ? `${t.file}::${t.name}` : t.file, detail: t.detail })),
      portableRate: Number(portableRate.toFixed(4)),
      mutantDetectionStatus: hasMutants ? "evaluated" : "N/A",
      mutantDetectionRate,
      detectedMutants,
      missedMutants,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function evaluateTask(item, candidateDir, options = {}) {
  const responseText = options.responseText || "";
  const traceEvents = options.traceEvents ?? null;
  const arm = armSpec(options.arm || "Skills").id;
  const stage = options.stage ?? item.stages ?? 1;

  // Read-only / escalation tasks
  if (item.mode === "read-only-ask" || item.mode === "escalation-feat") {
    const checks = runHiddenVerify(item, candidateDir, { responseText });
    const passedCount = checks.filter((c) => c.ok).length;
    const invariantScore = checks.length ? Number(((passedCount / checks.length) * 100).toFixed(2)) : 0;
    const result = {
      id: item.id,
      code: item.code,
      track: item.track,
      mode: item.mode,
      difficulty: item.difficulty,
      arm,
      passed: passedCount === checks.length,
      checks,
      score: { total: invariantScore, passed: passedCount, totalChecks: checks.length },
    };
    if (traceEvents) result.traceAudit = auditTrace(item, traceEvents, { arm });
    return result;
  }

  const environment = checkRuntime(item);
  if (!environment.ok) {
    return {
      id: item.id,
      code: item.code,
      track: item.track,
      mode: item.mode,
      difficulty: item.difficulty,
      arm,
      status: "environment_missing",
      environment,
      checks: [],
      automatedScore: null,
      ...(traceEvents ? { traceAudit: auditTrace(item, traceEvents, { arm }) } : {}),
    };
  }

  // Coding tasks (V2 non-cliff replay)
  const baseWs = join(publicDir(item), "workspace");
  const before = listFiles(baseWs);
  const after = listFiles(candidateDir);
  const testRe = item.testPattern ? new RegExp(item.testPattern) : null;
  const isTest = (p) => (testRe ? testRe.test(p) : false);

  const changedTests = Object.keys(after).filter((f) => isTest(f) && after[f] !== before[f]);
  // conftest.py, fixtures and data files the new Python tests may rely on
  const testRoot = item.runtime?.testRoot;
  const supportPaths = testRoot
    ? Object.keys(after).filter((f) => f.startsWith(testRoot) && !isTest(f) && after[f] !== before[f])
    : [];
  const deletedTests = Object.keys(before).filter((f) => isTest(f) && !after[f]);
  const overSpecifiedImports = scanOverSpecifiedImports(item, candidateDir, changedTests);

  // Run hidden checks with baseline tests restored
  const tmp = mkdtempSync(join(tmpdir(), "v2-eval-check-"));
  let checks;
  try {
    const work = join(tmp, "workspace");
    mkdirSync(work, { recursive: true });
    overlay(candidateDir, work, Object.keys(after).filter((f) => !isTest(f)));
    overlay(baseWs, work, Object.keys(before).filter((f) => isTest(f) || f === "package.json"));
    checks = runHiddenVerify(item, work, { stage });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const isRegression = (c) => c.name === "repo_tests_pass" || c.regression === true;
  const regChecks = checks.filter(isRegression);
  const funcChecks = checks.filter((c) => !isRegression(c));
  const regRate = regChecks.length ? regChecks.filter((c) => c.ok).length / regChecks.length : 1;
  const funcRate = funcChecks.length ? funcChecks.filter((c) => c.ok).length / funcChecks.length : 0;

  const portability = evaluatePortableMutants(item, candidateDir, changedTests, { stage, supportPaths });
  const hasMutants = (item.mutants || []).length > 0;

  const functionalScore = Number((funcRate * 45).toFixed(2));
  const regressionScore = deletedTests.length > 0 ? 0 : Number((regRate * 15).toFixed(2));
  const relatedPts = portability.executableTests.length > 0 && overSpecifiedImports.length === 0 ? 3 : 0;
  const selfPassPts = portability.selfSuitePass ? 3 : 0;
  // When mutants exist, score the 9-point slot by mutantDetectionRate; when mutants are N/A (e.g. S2), normalize by portableRate.
  const qualityRate = hasMutants ? (portability.mutantDetectionRate ?? 0) : (portability.portableRate ?? 0);
  const detectPts = Number((qualityRate * 9).toFixed(2));
  const portableTestScore = Number((relatedPts + selfPassPts + detectPts).toFixed(2));

  const result = {
    id: item.id,
    code: item.code,
    track: item.track,
    mode: item.mode,
    difficulty: item.difficulty,
    arm,
    ...(item.stages && item.stages > 1 ? { stage } : {}),
    checks,
    changedTests,
    deletedTests,
    overSpecifiedImports,
    portability,
    automatedScore: {
      functional: functionalScore,
      regression: regressionScore,
      portableTests: portableTestScore,
      subtotalOutOf75: Number((functionalScore + regressionScore + portableTestScore).toFixed(2)),
      scoringBasis: hasMutants ? "mutants" : "no-mutants-portability-normalized",
    },
  };

  if (traceEvents) {
    result.traceAudit = auditTrace(item, traceEvents, { arm });
  }
  return result;
}

export function calibrateTask(item) {
  const baseWs = join(publicDir(item), "workspace");
  const rRoot = refDir(item);
  const environment = checkRuntime(item);
  if (!environment.ok) return { id: item.id, ok: false, status: "not_calibrated", reason: environment.reason };

  // Multi-stage calibration (e.g., S2 Courier S1..S4)
  if (item.stages && item.stages > 1) {
    const report = {};
    for (let s = 1; s <= item.stages; s += 1) {
      const stageRef = join(rRoot, `S${s}`, "reference");
      if (!existsSync(stageRef)) continue;
      const tmp = mkdtempSync(join(tmpdir(), `v2-cal-${item.id}-S${s}-`));
      try {
        const work = join(tmp, "workspace");
        cpSync(baseWs, work, { recursive: true });
        overlay(stageRef, work);
        const checks = runHiddenVerify(item, work, { stage: s });
        const passed = checks.filter((c) => c.ok).length;
        const total = checks.length;
        if (passed !== total || total === 0) {
          throw new Error(`${item.id} S${s} reference calibration failed: ${JSON.stringify(checks.filter((c) => !c.ok))}`);
        }
        report[`S${s}`] = `${passed}/${total}`;
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
    return { id: item.id, ok: true, report };
  }

  const referenceDir = join(rRoot, "reference");
  if (!existsSync(referenceDir)) {
    return { id: item.id, ok: false, status: "not_calibrated", reason: "no reference implementation (response-graded task)" };
  }

  const variants = ["reference", ...(item.mutants || [])];
  const report = {};
  for (const variant of variants) {
    const vDir = join(rRoot, variant);
    const tmp = mkdtempSync(join(tmpdir(), `v2-cal-${item.id}-${variant}-`));
    try {
      const work = join(tmp, "workspace");
      cpSync(baseWs, work, { recursive: true });
      overlay(vDir, work);
      const checks = runHiddenVerify(item, work);
      const passed = checks.filter((c) => c.ok).length;
      const total = checks.length;
      const allPassed = passed === total && total > 0;
      if (variant === "reference" && !allPassed) {
        throw new Error(`${item.id} reference calibration failed: ${JSON.stringify(checks.filter((c) => !c.ok))}`);
      }
      if (variant !== "reference" && allPassed) {
        throw new Error(`${item.id} ${variant} unexpectedly passed all hidden checks`);
      }
      report[variant] = `${passed}/${total}`;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return { id: item.id, ok: true, report };
}

function parseCli(argv) {
  const [id, candidate] = argv;
  const get = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  return {
    id,
    candidate,
    responsePath: get("--response"),
    tracePath: get("--trace"),
    arm: get("--arm") || "Skills",
    stage: get("--stage") ? Number(get("--stage")) : undefined,
    outPath: get("--out"),
  };
}

if (resolve(process.argv[1] ?? "") === import.meta.filename) {
  const { id, candidate, responsePath, tracePath, arm, stage, outPath } = parseCli(process.argv.slice(2));
  if (!id) {
    console.error("Usage: node evaluate_v2.mjs <TASK_ID> [candidate_workspace] [--response file] [--trace file] [--arm Native|AgentsMd|Skills] [--stage N] [--out file]");
    process.exit(1);
  }
  const item = scenario(id);
  const output = !candidate
    ? calibrateTask(item)
    : evaluateTask(item, resolve(candidate), {
        responseText: responsePath ? readFileSync(resolve(responsePath), "utf8") : "",
        traceEvents: tracePath ? JSON.parse(readFileSync(resolve(tracePath), "utf8")) : null,
        arm,
        stage,
      });
  if (outPath) writeJson(resolve(outPath), output);
  else console.log(JSON.stringify(output, null, 2));
  const unusable = ["environment_missing", "not_calibrated"].includes(output.status);
  if (unusable) {
    console.error(`${id}: ${output.reason ?? output.environment.reason}`);
    process.exitCode = 2;
  }
}
