#!/usr/bin/env node
// Supplementary evidence for T3/T4 (not scored): run the repository's ORIGINAL test suite against each
// candidate's source and list tests that pass on the untouched baseline but fail on the candidate.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicDir, scenario } from "../bank.mjs";
import { OUT, matrix, runDir } from "./matrix.mjs";

const SETUP = {
  T3: { src: "fastapi", tests: "tests", path: "/w", args: "-c /dev/null -p anyio.pytest_plugin --ignore=tests/test_tutorial --ignore=tests/benchmarks" },
  T4: { src: "src", tests: "testing", path: "/w/src", args: "" },
};
function outcomes(task, srcDir) {
  const { src, tests, path, args } = SETUP[task];
  const tmp = mkdtempSync(join(tmpdir(), "suite-"));
  try {
    cpSync(join(publicDir(scenario(task)), "workspace"), join(tmp, "w"), { recursive: true });
    if (srcDir) { rmSync(join(tmp, "w", src), { recursive: true }); cpSync(join(srcDir, src), join(tmp, "w", src), { recursive: true }); }
    spawnSync("docker", ["run", "--rm", "--network", "none", "--memory", "2g", "-v", `${join(tmp, "w")}:/w`, "-w", "/w", "-e", `PYTHONPATH=${path}`, "coding-cases:py", "sh", "-c",
      `timeout 900 python -m pytest ${args} --rootdir /w -q -p no:cacheprovider --continue-on-collection-errors --junitxml=/w/junit.xml ${tests} >/w/suite.log 2>&1`], { timeout: 1000_000 });
    if (!existsSync(join(tmp, "w/junit.xml"))) return null;
    const xml = readFileSync(join(tmp, "w/junit.xml"), "utf8");
    const res = new Map();
    for (const m of xml.matchAll(/<testcase classname="([^"]*)" name="([^"]*)"[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g)) res.set(`${m[1]}::${m[2]}`, /<(failure|error)\b/.test(m[4] ?? "") ? "fail" : /<skipped\b/.test(m[4] ?? "") ? "skip" : "pass");
    return res;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
const result = {};
for (const task of Object.keys(SETUP)) {
  const runs = [outcomes(task), outcomes(task)];
  const stable = [...runs[0]].filter(([k, v]) => v === "pass" && runs[1].get(k) === "pass").map(([k]) => k);
  console.log(task, "baseline stable passes", stable.length, "of", runs[0].size);
  for (const spec of matrix({ tasks: [task] })) {
    if (!existsSync(join(runDir(spec), "result.json"))) continue;
    const { attempt } = JSON.parse(readFileSync(join(runDir(spec), "result.json"), "utf8"));
    const ws = join(runDir(spec), `attempt-${attempt}/task/workspace`);
    const broken = (o) => stable.filter((k) => o?.get(k) !== "pass");
    let bad = broken(outcomes(task, ws));
    if (bad.length) { const again = new Set(broken(outcomes(task, ws))); bad = bad.filter((k) => again.has(k)); }
    result[spec.id] = { baseline: stable.length, broken: bad };
    console.log(spec.id, bad.length, bad.slice(0, 6).join(" ; "));
    writeFileSync(join(OUT, "existing-suite.json"), JSON.stringify(result, null, 2));
  }
}
