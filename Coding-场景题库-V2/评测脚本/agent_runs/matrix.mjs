import { join, resolve } from "node:path";
import { BANK } from "../bank.mjs";

export const AGENTS = {
  pi: { bin: "pi", planMode: false },
  omp: { bin: "omp", planMode: false },
  "omp-plan": { bin: "omp", planMode: true },
};
export const ARMS = ["Native", "AgentsMd"];
export const MODELS = { kimi: "moonshot/kimi-k3.1-pro", deepseek: "deepseek-v4.1-flash" };
export const PILOT = ["Q1", "D2", "S1", "T1"];
export const THINKING = "high";
export const MAX_TOKENS = 65536;
export const CONTEXT_WINDOW = 1048576;
export const OUT = resolve(process.env.EVAL_OUT ?? "output/agent-eval");

export function matrix({ tasks = BANK.map((b) => b.id), agents = Object.keys(AGENTS), arms = ARMS, models = Object.keys(MODELS) } = {}) {
  const specs = [];
  for (const task of tasks) for (const model of models) for (const agent of agents) for (const arm of arms) {
    specs.push({ id: `${task}__${agent}__${arm}__${model}`, task, agent, arm, model });
  }
  return specs;
}
export const runDir = (spec) => join(OUT, "runs", spec.id);
