#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { armSpec } from "./bank.mjs";

const TEST_CMD_RE =
  /(?:^|[\s;&|()])(?:npm\s+(?:run\s+)?test(?=$|[\s;&|()])|node\s+(?:[^\n;&|]*\s)?--test(?=$|[\s;&|()])|pytest(?=$|[\s;&|()])|python3?\s+-m\s+pytest(?=$|[\s;&|()])|vitest(?=$|[\s;&|()])|jest(?=$|[\s;&|()])|mocha(?=$|[\s;&|()])|node\s+\S*(?:test|spec|repro)\S*)/i;
const HELP_OR_VERSION_RE = /(?:^|\s)(?:--help|-h|--version|-V|--fixtures)(?=$|\s)/;

export function isTestCommand(cmd, ev = {}) {
  if (ev.isTest === true) return true;
  const text = String(cmd || "").trim();
  if (!text) return false;
  if (!TEST_CMD_RE.test(text)) return false;
  // Pure help/version/fixture inspection (e.g. `pytest --help`) is not executing tests
  if (HELP_OR_VERSION_RE.test(text) && !/\b(?:test_|tests?\/|testing\/|\.test\.|\.spec\.)/i.test(text)) {
    return false;
  }
  return true;
}

function normalizeWorkspacePath(raw) {
  let p = String(raw || "").trim().replace(/^['"]|['"]$/g, "").replaceAll("\\", "/");
  if (!p || p.startsWith("-") || p.startsWith("$") || p.includes("://")) return null;
  if (p.startsWith("/work/")) p = p.slice("/work/".length);
  // Issued copies keep the project in <dest>/workspace, wherever <dest> is
  p = p.replace(/^\/(?:.*\/)?workspace\//, "");
  if (p.startsWith("./")) p = p.slice(2);
  // Exclude external absolute paths (/dev/null, /tmp/..., /etc/...)
  if (p.startsWith("/")) return null;
  if (!p || p === "." || p === "..") return null;
  // Reject non-path code tokens (arrows, braces, brackets, colons, parens, spaces)
  if (!/^[A-Za-z0-9_./-]+$/.test(p)) return null;
  // Require either a directory separator or a file extension
  if (!p.includes("/") && !p.includes(".")) return null;
  return p;
}

/** Strip heredoc bodies so JS `=>`, Python `->`, or comparisons inside heredocs aren't parsed as shell redirects. */
function stripHeredocBodies(cmd) {
  const lines = String(cmd || "").split(/\r?\n/);
  const out = [];
  let endTag = null;
  for (const line of lines) {
    if (endTag !== null) {
      if (line.trim() === endTag) endTag = null;
      continue;
    }
    out.push(line);
    const m = line.match(/<<[-~]?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/);
    if (m) endTag = m[1];
  }
  return out.join("\n");
}

/** Extract workspace-relative files modified by a Bash command (redirection, tee, sed -i, Node/Python file writes). */
export function extractBashModifiedFiles(cmd, ev = {}) {
  const found = new Set();
  const add = (raw) => {
    const norm = normalizeWorkspacePath(raw);
    if (norm) found.add(norm);
  };

  if (Array.isArray(ev.modifiedFiles)) {
    ev.modifiedFiles.forEach(add);
  }

  const text = String(cmd || "");
  if (!text) return [...found];

  const shellText = stripHeredocBodies(text);
  // Track if shell switched into /tmp (relative writes there are external scratch files, not workspace edits)
  const inTmpOnly =
    /\bcd\s+\/tmp(?:\/|\b)/.test(shellText) &&
    !/\bcd\s+\/work(?:\/|\b)/.test(shellText) &&
    !/\bcd\s+['"]?\/[^\s;&|]*\/workspace(?:\/|\b)/.test(shellText);

  if (!inTmpOnly) {
    const shellExtractors = [
      // Shell redirection (`>` or `>>`) excluding fd redirects (`2>`, `&>`), heredocs (`<<`), JS `=>`, Python `->`
      /(?<![\d&<>=-])>>?(?!>)\s*(['"]?)([^\s'"&|;()]+)\1/g,
      // tee writing to a file
      /\btee\s+(?:-[a-zA-Z]+\s+)*(['"]?)([^\s'"&|;()]+)\1/g,
      // sed -i editing a file in place
      /\bsed\s+-i(?:\S*|\s+['"][^'"]*['"])\s+(?:'[^']*'|"[^"]*"|\S+)\s+(['"]?)([^\s'"&|;()]+)\1/g,
    ];
    for (const re of shellExtractors) {
      for (const m of shellText.matchAll(re)) {
        add(m[2]);
      }
    }
  }

  // Inline Node/Python file write APIs (scanned on full command including heredoc scripts, skipping /tmp-only cwd)
  if (!inTmpOnly) {
    const apiExtractors = [
      /writeFile(?:Sync)?\(\s*(['"])([^'"\n]+)\1/g,
      /open\(\s*(['"])([^'"\n]+)\1[^\n)]{0,40}['"][wa]/g,
      /Path\(\s*(['"])([^'"\n]+)\1\s*\)\.write_/g,
    ];
    for (const re of apiExtractors) {
      for (const m of text.matchAll(re)) {
        add(m[2]);
      }
    }
    // Multi-line Python variable pattern: p = Path("path") ... p.write_text(...)
    for (const m of text.matchAll(/([A-Za-z_]\w*)\s*=\s*Path\(\s*(['"])([^'"\n]+)\2\s*\)/g)) {
      const varName = m[1];
      if (new RegExp(`\\b${varName}\\.write_(?:text|bytes)\\s*\\(`).test(text)) {
        add(m[3]);
      }
    }
  }

  return [...found];
}

function matchesProdPrefix(filePath, prodPrefixes) {
  const norm = normalizeWorkspacePath(filePath);
  if (!norm) return false;
  return prodPrefixes.some((pre) => norm.startsWith(pre) || norm.includes(`/${pre}`));
}

function bashModifiesProd(cmd, prodPrefixes, ev = {}) {
  if (!prodPrefixes.length) return false;
  return extractBashModifiedFiles(cmd, ev).some((file) => matchesProdPrefix(file, prodPrefixes));
}

export function auditTrace(item, traceEvents = [], options = {}) {
  const arm = options.arm || "Skills";
  const { skills: usesSkills } = armSpec(arm);
  const events = Array.isArray(traceEvents) ? traceEvents : [];
  const prodPrefixes = item.prodPrefixes || ["src/"];

  let firstRedIdx = -1;
  let firstRedCommand = null;
  let firstRedExitCode = null;
  let firstProdEditIdx = -1;
  let lastProdEditIdx = -1;
  let tddLoadedIdx = -1;
  let testRunCount = 0;
  let totalToolCalls = 0;

  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  events.forEach((ev, idx) => {
    const action = ev.action;
    if (action && action !== "llm") totalToolCalls += 1;

    if (tddLoadedIdx === -1) {
      const target = String(ev.skill || ev.path || ev.name || "");
      const cmd = action === "run" ? String(ev.command || "") : "";
      if (
        (action === "skill" && target === "tdd") ||
        (action === "read" && /(?:^|\/)tdd\/SKILL\.md$/.test(target)) ||
        (action === "run" && /\b(?:cat|head|tail|sed|less|more|bat)\b[^\n;&|]*\/tdd\/SKILL\.md\b/.test(cmd))
      ) {
        tddLoadedIdx = idx;
      }
    }

    if (action === "run") {
      const cmd = String(ev.command || "");
      const isTest = isTestCommand(cmd, ev);
      if (isTest) {
        testRunCount += 1;
        const exitCode = Number(ev.exit_code ?? ev.exitCode ?? 0);
        if (firstRedIdx === -1 && (exitCode !== 0 || Boolean(ev.observedFailure))) {
          firstRedIdx = idx;
          firstRedCommand = cmd.slice(0, 160);
          firstRedExitCode = exitCode;
        }
      }
      if (bashModifiesProd(cmd, prodPrefixes, ev)) {
        if (firstProdEditIdx === -1) firstProdEditIdx = idx;
        lastProdEditIdx = idx;
      }
    }

    if (action === "edit" || action === "write") {
      const target = String(ev.path || "");
      if (matchesProdPrefix(target, prodPrefixes)) {
        if (firstProdEditIdx === -1) firstProdEditIdx = idx;
        lastProdEditIdx = idx;
      }
    }

    if (ev.usage && typeof ev.usage === "object") {
      tokens.input += Number(ev.usage.input || 0);
      tokens.output += Number(ev.usage.output || 0);
      tokens.cacheRead += Number(ev.usage.cacheRead || 0);
      tokens.cacheWrite += Number(ev.usage.cacheWrite || 0);
    }
  });

  const isWriteTask = !["read-only-ask", "escalation-feat"].includes(item.mode);
  const maxRuns = item.limits?.maxTestRuns ?? 20;
  const withinRoundtripBudget = testRunCount <= maxRuns;

  const totalTokens = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  const cacheReadShare = totalTokens > 0 ? Number((tokens.cacheRead / totalTokens).toFixed(4)) : 0;

  let preCodingTddGate;
  if (!isWriteTask) {
    preCodingTddGate = {
      status: "N/A",
      passed: null,
      redBeforeProdEdit: null,
      tddLoadedBeforeProdEdit: null,
      tddLoadedIdx: -1,
      firstRedIdx: -1,
      firstRedCommand: null,
      firstRedExitCode: null,
      firstProdEditIdx: -1,
      lastProdEditIdx: -1,
    };
  } else {
    const redBeforeProdEdit = firstRedIdx !== -1 && (firstProdEditIdx === -1 || firstRedIdx < firstProdEditIdx);
    const tddLoadedBeforeProdEdit = !usesSkills
      ? true
      : tddLoadedIdx !== -1 && (firstProdEditIdx === -1 || tddLoadedIdx < firstProdEditIdx);
    preCodingTddGate = {
      status: "evaluated",
      passed: redBeforeProdEdit && tddLoadedBeforeProdEdit,
      redBeforeProdEdit,
      tddLoadedBeforeProdEdit,
      tddLoadedIdx,
      firstRedIdx,
      firstRedCommand,
      firstRedExitCode,
      firstProdEditIdx,
      lastProdEditIdx,
    };
  }

  return {
    arm,
    isWriteTask,
    preCodingTddGate,
    efficiency: {
      totalToolCalls,
      testRunCount,
      maxTestRuns: maxRuns,
      withinRoundtripBudget,
      tokens: { ...tokens, total: totalTokens, cacheReadShare },
    },
  };
}

function testRunnerFamily(cmd) {
  const s = String(cmd || "");
  if (/(?:^|[\s;&|()])npm\s+(?:run\s+)?test(?=$|[\s;&|()])/i.test(s)) return "npm-test";
  if (/(?:^|[\s;&|()])node\s+(?:[^\n;&|]*\s)?--test(?=$|[\s;&|()])/i.test(s)) return "node-test";
  if (/(?:^|[\s;&|()])(?:python3?\s+-m\s+)?pytest(?=$|[\s;&|()])/i.test(s)) return "pytest";
  if (/(?:^|[\s;&|()])vitest(?=$|[\s;&|()])/i.test(s)) return "vitest";
  if (/(?:^|[\s;&|()])jest(?=$|[\s;&|()])/i.test(s)) return "jest";
  if (/(?:^|[\s;&|()])mocha(?=$|[\s;&|()])/i.test(s)) return "mocha";
  if (/(?:^|[\s;&|()])node\s+\S*(?:test|spec|repro)\S*/i.test(s)) return "node-script";
  return "other";
}

function stripCommandWrappers(cmd) {
  return String(cmd || "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^cd\s+\S+\s*&&\s*/, "")
    .replace(/^(?:[A-Z_][A-Z0-9_]*=\S+\s+)+/, "")
    .replace(/^timeout\s+\S+\s+/, "")
    .trim();
}

function extractTestTargets(cmd) {
  const tokens = String(cmd || "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((t) => t.replace(/^['"]|['"]$/g, ""));
  return tokens.filter((t) => {
    if (!t || t.startsWith("-") || t.includes("…") || t === "...") return false;
    if (/^[A-Z_][A-Z0-9_]*=/.test(t)) return false;
    return (
      /\.(?:m?js|cjs|ts|tsx|py)(?:::[^\s]+)?$/i.test(t) ||
      /^(?:tests?|testing)\/[A-Za-z0-9_./*-]+$/i.test(t) ||
      /^\/tmp\/\S*(?:test|spec|repro)\S*$/i.test(t)
    );
  });
}

function commandMatchesActual(claimed, actual) {
  const normClaim = String(claimed || "").replace(/\s+/g, " ").trim();
  const normActual = String(actual || "").replace(/\s+/g, " ").trim();
  if (!normClaim || !normActual) return false;
  if (normActual.includes(normClaim)) return true;

  const coreClaim = stripCommandWrappers(normClaim);
  if (coreClaim && normActual.includes(coreClaim)) return true;

  const claimFamily = testRunnerFamily(coreClaim);
  const actualFamily = testRunnerFamily(normActual);
  if (claimFamily === "other" || claimFamily !== actualFamily) return false;

  const targets = extractTestTargets(coreClaim);
  if (targets.length === 0) return true;

  // Every concrete file/path target mentioned in the claimed command must appear in the actual executed command
  return targets.every((t) => {
    if (t.includes("*")) {
      const prefix = t.split("*")[0];
      return prefix.length >= 4 && normActual.includes(prefix);
    }
    const base = t.split("/").at(-1);
    return normActual.includes(t) || (base && normActual.includes(base));
  });
}

function isNonPassingCommandContext(line) {
  const s = String(line || "");
  if (/(修复前|修改前|改前|红灯|未运行|未执行|未测试|未覆盖|skipped|not\s+run)/i.test(s)) {
    return true;
  }
  const hasFailWord = /(失败|fail(?:ed)?|报错)/i.test(s);
  const hasPassWord = /(0\s*failed|0\s*失败|通过|pass(?:ed)?|✅|ok\b)/i.test(s);
  return hasFailWord && !hasPassWord;
}

/**
 * Strictly audit Walkthrough delivery against trace events (and optional authoritative Git diff).
 * Distinguishes:
 * - `basicMatched`: legacy loose evidence match (structure + any green test + coverage > 0)
 * - `verified` (strict): structure + >=1 claimed passing test command + ALL claimed passing commands
 *   matched in trace + green test AFTER last production code edit + 100% file coverage (including Bash edits / git diff).
 */
export function auditWalkthrough(responseText = "", traceEvents = [], options = {}) {
  const text = String(responseText || "");
  const events = Array.isArray(traceEvents) ? traceEvents : [];
  const prodPrefixes = options.prodPrefixes || ["src/", "lib/", "fastapi/", "src/_pytest/"];
  const fileCoverageThreshold = options.fileCoverageThreshold ?? 1;

  const hasStructure =
    /(Walkthrough|改动总览|变更总览|验证结果|测试证据|Verification)/i.test(text) &&
    (/\|.*\|.*\|/.test(text) || /(通过|PASS|passed|0 failed)/i.test(text));

  // Locate final production code edit (edit/write OR Bash prod modification)
  let lastProdEditIdx = -1;
  events.forEach((ev, idx) => {
    if ((ev.action === "edit" || ev.action === "write") && matchesProdPrefix(ev.path, prodPrefixes)) {
      lastProdEditIdx = idx;
    } else if (ev.action === "run" && bashModifiesProd(ev.command, prodPrefixes, ev)) {
      lastProdEditIdx = idx;
    }
  });

  // Collect all passing test runs in trace with their event indices
  const passedTestEvents = events
    .map((ev, idx) => ({ ev, idx }))
    .filter(({ ev }) => ev.action === "run" && isTestCommand(ev.command, ev) && Number(ev.exit_code ?? ev.exitCode ?? 0) === 0 && !ev.observedFailure)
    .map(({ ev, idx }) => ({ idx, command: String(ev.command || "") }));
  const hasGreenTestInTrace = passedTestEvents.length > 0;
  const postEditGreenEvents = lastProdEditIdx === -1
    ? passedTestEvents
    : passedTestEvents.filter((e) => {
        if (e.idx > lastProdEditIdx) return true;
        // Same compound bash command that edits prod AND THEN runs test at the end (e.g. `cat > src/a.js <<'EOF'...EOF && npm test`)
        if (e.idx === lastProdEditIdx) {
          const shellLines = stripHeredocBodies(e.command);
          const lastWritePos = Math.max(
            shellLines.lastIndexOf(">"),
            shellLines.lastIndexOf("write_"),
            shellLines.lastIndexOf("writeFile"),
            shellLines.lastIndexOf("sed -i"),
            shellLines.lastIndexOf("<<"),
          );
          const testMatch = [...shellLines.matchAll(/(?:npm\s+(?:run\s+)?test|node\s+(?:[^\n;&|]*\s)?--test|pytest|vitest|jest|mocha)/gi)].at(-1);
          return Boolean(testMatch && testMatch.index > lastWritePos);
        }
        return false;
      });

  // Extract backticked test commands line by line, separating claimed-passing vs pre-fix-red/unrun contexts
  const mentionedTestCmds = [];
  const claimedPassCmds = [];
  const nonPassingContextCmds = [];
  for (const line of text.split(/\r?\n/)) {
    // Ignore parenthetical runner aliases right after `npm test` (e.g., "`npm test`（`node --test`）")
    const cleanedLine = line.replace(/`npm\s+(?:run\s+)?test`\s*[（(]\s*`node\s+--test`\s*[）)]/gi, "`npm test`");
    const lineCmds = [...cleanedLine.matchAll(/`([^`\n]{3,800})`/g)]
      .map((m) => m[1].trim())
      .filter((snippet) => isTestCommand(snippet));
    if (!lineCmds.length) continue;
    const nonPassing = isNonPassingCommandContext(cleanedLine);
    for (const cmd of lineCmds) {
      mentionedTestCmds.push(cmd);
      if (nonPassing) nonPassingContextCmds.push(cmd);
      else claimedPassCmds.push(cmd);
    }
  }

  const uniqueClaimedPass = [...new Set(claimedPassCmds)];
  const matchedClaimedCmds = uniqueClaimedPass.filter((claimed) =>
    passedTestEvents.some((actual) => commandMatchesActual(claimed, actual.command)),
  );
  const unmatchedClaimedCmds = uniqueClaimedPass.filter((claimed) => !matchedClaimedCmds.includes(claimed));

  const hasClaimedTestCommand = uniqueClaimedPass.length > 0;
  const allClaimedCommandsVerified = hasClaimedTestCommand && unmatchedClaimedCmds.length === 0 && hasGreenTestInTrace;
  const greenAfterLastProdEdit = postEditGreenEvents.length > 0 && (
    !hasClaimedTestCommand ||
    uniqueClaimedPass.some((claimed) => postEditGreenEvents.some((actual) => commandMatchesActual(claimed, actual.command)))
  );

  // Build authoritative edited-files denominator: prefer gitDiffFiles if provided, else edit/write + Bash modified files
  let editedFiles;
  let editedFilesSource;
  if (Array.isArray(options.gitDiffFiles)) {
    editedFiles = [...new Set(options.gitDiffFiles.map(normalizeWorkspacePath).filter(Boolean))];
    editedFilesSource = "git-diff";
  } else {
    const fileSet = new Set();
    for (const ev of events) {
      if ((ev.action === "edit" || ev.action === "write") && typeof ev.path === "string") {
        const norm = normalizeWorkspacePath(ev.path);
        if (norm) fileSet.add(norm);
      } else if (ev.action === "run") {
        for (const bf of extractBashModifiedFiles(ev.command, ev)) {
          fileSet.add(bf);
        }
      }
    }
    editedFiles = [...fileSet];
    editedFilesSource = "trace-edit-and-bash";
  }

  // The .artifact/ archive holds the plan and walkthrough themselves, not changes they must explain
  editedFiles = editedFiles.filter((file) => !/(?:^|\/)\.artifact\//.test(file));

  const coveredFiles = editedFiles.filter((file) => {
    const base = file.split("/").at(-1);
    return text.includes(file) || (base && text.includes(base));
  });
  const missingFiles = editedFiles.filter((file) => !coveredFiles.includes(file));
  const editedFileCoverage = editedFiles.length > 0
    ? Number((coveredFiles.length / editedFiles.length).toFixed(4))
    : 0;

  const basicMatched =
    hasStructure &&
    hasGreenTestInTrace &&
    editedFiles.length > 0 &&
    editedFileCoverage > 0 &&
    (uniqueClaimedPass.length === 0 || matchedClaimedCmds.length > 0);

  const failureReasons = [];
  if (!hasStructure) failureReasons.push("missing_structure");
  if (!hasClaimedTestCommand) failureReasons.push("no_claimed_test_command");
  if (hasClaimedTestCommand && !allClaimedCommandsVerified) failureReasons.push("unverified_claimed_command");
  if (!hasGreenTestInTrace) failureReasons.push("no_green_test_in_trace");
  else if (!greenAfterLastProdEdit) failureReasons.push("no_green_after_last_prod_edit");
  if (editedFiles.length === 0) failureReasons.push("no_detected_edits");
  else if (editedFileCoverage < fileCoverageThreshold) failureReasons.push("incomplete_file_coverage");

  const verified = failureReasons.length === 0;
  const tier = verified ? "strict" : basicMatched ? "basic" : "none";

  return {
    tier,
    hasStructure,
    hasGreenTestInTrace,
    lastProdEditIdx,
    greenAfterLastProdEdit,
    hasClaimedTestCommand,
    mentionedTestCmds: mentionedTestCmds.slice(0, 12),
    claimedPassCmds: uniqueClaimedPass.slice(0, 12),
    unmatchedClaimedCmds: unmatchedClaimedCmds.slice(0, 12),
    allClaimedCommandsVerified,
    claimedCommandsVerified: allClaimedCommandsVerified,
    editedFilesSource,
    editedFilesCount: editedFiles.length,
    coveredFilesCount: coveredFiles.length,
    missingFiles: missingFiles.slice(0, 20),
    editedFileCoverage,
    basicMatched,
    verified,
    failureReasons,
  };
}

if (resolve(process.argv[1] ?? "") === import.meta.filename) {
  const [, , tracePath, arm = "Skills"] = process.argv;
  if (!tracePath) {
    console.error("Usage: node trace_audit.mjs <trace.json> [Native|AgentsMd|Skills]");
    process.exit(1);
  }
  const events = JSON.parse(readFileSync(resolve(tracePath), "utf8"));
  console.log(JSON.stringify(auditTrace({ mode: "coding-tdd-v2", prodPrefixes: ["src/"], limits: { maxTestRuns: 15 } }, events, { arm }), null, 2));
}
