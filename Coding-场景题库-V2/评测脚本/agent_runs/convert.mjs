// Agent RPC events -> trace_audit events. Both agents share the same event vocabulary.
import { existsSync, readFileSync } from "node:fs";

const FAILED_TESTS = /^# fail [1-9]|^ℹ fail [1-9]|^not ok \d|(?:^|[\s,=])[1-9]\d* (?:failed|errors?)\b(?=.*\bin [\d.]+s)|^(?:FAILED|ERROR) \S+/m;
const resultText = (r) => (r?.content ?? []).map((c) => c.text ?? "").join("\n");

function exitCode(ev, text) {
  const d = ev.result?.details ?? {};
  if (Number.isInteger(d.exitCode)) return d.exitCode;
  const m = /(?:Command exited with code|\[exit code) (-?\d+)/.exec(text);
  if (m) return Number(m[1]);
  return ev.isError ? 1 : 0;
}

export function readEvents(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}

export function toTrace(events) {
  const calls = new Map();
  const trace = [];
  for (const ev of events) {
    if (ev.type === "message_end" && ev.message?.role === "assistant" && ev.message.usage) {
      const { input, output, cacheRead, cacheWrite } = ev.message.usage;
      trace.push({ at: ev.at, action: "llm", usage: { input, output, cacheRead, cacheWrite } });
    }
    if (ev.type === "tool_execution_start") calls.set(ev.toolCallId, ev);
    if (ev.type !== "tool_execution_end") continue;
    const args = calls.get(ev.toolCallId)?.args ?? {};
    const text = resultText(ev.result);
    const base = { at: ev.at, tool: ev.toolName };
    if (ev.toolName === "bash" || ev.toolName === "eval") {
      const code = exitCode(ev, text);
      trace.push({ ...base, action: "run", command: String(args.command ?? args.code ?? ""), exit_code: code, observedFailure: FAILED_TESTS.test(text), outputTail: text.slice(-1500) });
    } else if (ev.toolName === "edit") {
      const rejected = ev.isError ? true : null;
      const paths = args.path ? [args.path] : [...String(args.input ?? "").matchAll(/^@@:(?:open|create|write)\s+(.+)$/gm)].map((m) => m[1].trim());
      if (!paths.length) paths.push(...[...text.matchAll(/^\[((?:\/|workspace\/)[^\]#]+)[^\]]*\]$/gm)].map((m) => m[1]));
      for (const path of new Set(paths)) trace.push({ ...base, action: rejected ? "edit-failed" : "edit", path });
    } else if (ev.toolName === "write") {
      trace.push({ ...base, action: ev.isError ? "write-failed" : "write", path: args.path });
    } else if (ev.toolName === "read") {
      trace.push({ ...base, action: "read", path: args.path });
    } else {
      trace.push({ ...base, action: ev.toolName });
    }
  }
  return trace;
}
