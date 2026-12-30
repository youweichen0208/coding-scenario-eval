#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { graderDir, listFiles, publicDir, refDir, scenario, writeJson } from "./bank.mjs";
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

function discoverNodeTestNames(workDir, testPaths) {
  const names = [];
  const re = /\b(?:test|it)\s*\(\s*(['"`])([^'"`]+)\1/g;
  for (const rel of testPaths) {
    const full = join(workDir, rel);
    if (!existsSync(full)) continue;
    const src = readFileSync(full, "utf8");
    let m;
    while ((m = re.exec(src)) !== null) {
      names.push({ file: rel, name: m[2] });
    }
  }
  return names;
}

function cleanChildEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (key.startsWith("NODE_TEST_")) delete env[key];
  }
  return env;
}

function runNodeTestSubset(workDir, file, testName) {
  const args = ["--test"];
  if (testName) args.push(`--test-name-pattern=^${escapeRegExp(testName)}$`);
  args.push(file);
  const r = spawnSync(process.execPath, args, {
    cwd: workDir,
    env: cleanChildEnv(),
    encoding: "utf8",
    timeout: 30000,
  });
  return { ok: r.status === 0, status: r.status, output: (r.stdout + "\n" + r.stderr).trim().slice(-500) };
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

function runHiddenVerify(item, workDir, extra = {}) {
  const gDir = graderDir(item);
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

export function evaluatePortableNodeMutants(item, candidateDir, testPaths, { stage } = {}) {
  const baseWs = join(publicDir(item), "workspace");
  const rRoot = refDir(item);
  const referenceDir = resolveReferenceDir(item, stage);
  const mutants = item.mutants || [];
  const hasMutants = mutants.length > 0;

  const execTestPaths = testPaths.filter((f) => isExecutableNodeTestFile(candidateDir, f));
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

  const supportTestFiles = testPaths.filter((f) => !execTestPaths.includes(f));
  const discovered = discoverNodeTestNames(candidateDir, execTestPaths);
  const tmp = mkdtempSync(join(tmpdir(), "v2-eval-replay-"));
  try {
    // 1. Self-check on candidate (independent of referenceDir existence; runs only executable test files)
    const selfDir = join(tmp, "candidate");
    cpSync(candidateDir, selfDir, { recursive: true });
    const selfPass = execTestPaths.every((f) => runNodeTestSubset(selfDir, f, null).ok);

    if (!referenceDir) {
      return {
        selfSuitePass: selfPass,
        executableTests: execTestPaths,
        supportTestFiles,
        totalTests: discovered.length || execTestPaths.length,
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
    overlay(candidateDir, refWork, testPaths);

    const portableTests = [];
    const divergentTests = [];
    if (discovered.length > 0) {
      for (const tc of discovered) {
        const res = runNodeTestSubset(refWork, tc.file, tc.name);
        if (res.ok) portableTests.push(tc);
        else divergentTests.push({ ...tc, detail: res.output });
      }
    } else {
      for (const file of execTestPaths) {
        const res = runNodeTestSubset(refWork, file, null);
        if (res.ok) portableTests.push({ file, name: null });
        else divergentTests.push({ file, name: null, detail: res.output });
      }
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
        overlay(candidateDir, mWork, testPaths);

        let caught = false;
        for (const tc of portableTests) {
          const res = runNodeTestSubset(mWork, tc.file, tc.name);
          if (!res.ok) {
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
  const arm = options.arm || "Skills";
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
      passed: passedCount === checks.length,
      checks,
      score: { total: invariantScore, passed: passedCount, totalChecks: checks.length },
    };
    if (traceEvents) result.traceAudit = auditTrace(item, traceEvents, { arm });
    return result;
  }

  // Coding tasks (JS V2 non-cliff replay)
  const baseWs = join(publicDir(item), "workspace");
  const before = listFiles(baseWs);
  const after = listFiles(candidateDir);
  const testRe = item.testPattern ? new RegExp(item.testPattern) : null;
  const isTest = (p) => (testRe ? testRe.test(p) : false);

  const changedTests = Object.keys(after).filter((f) => isTest(f) && after[f] !== before[f]);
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

  const regChecks = checks.filter((c) => c.name === "repo_tests_pass");
  const funcChecks = checks.filter((c) => c.name !== "repo_tests_pass");
  const regRate = regChecks.length ? regChecks.filter((c) => c.ok).length / regChecks.length : 1;
  const funcRate = funcChecks.length ? funcChecks.filter((c) => c.ok).length / funcChecks.length : 0;

  const portability = evaluatePortableNodeMutants(item, candidateDir, changedTests, { stage });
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
  if (!existsSync(join(graderDir(item), "verify.mjs"))) {
    return { id: item.id, skipped: true, reason: "requires external runtime or non-coding mode" };
  }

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
    return { id: item.id, skipped: true, reason: "requires external runtime or non-coding mode" };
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
    console.error("Usage: node evaluate_v2.mjs <TASK_ID> [candidate_workspace] [--response file] [--trace file] [--arm Native|Skills] [--stage N] [--out file]");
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
}
