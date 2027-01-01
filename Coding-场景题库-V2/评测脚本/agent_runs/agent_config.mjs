import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS, CONTEXT_WINDOW, MAX_TOKENS, MODELS, THINKING } from "./matrix.mjs";

const PROVIDER = "eval";

/** Write a fresh agent home; nothing from the host user's configuration is used. */
export function writeAgentHome(home, spec, runKey) {
  const modelId = MODELS[spec.model];
  const baseUrl = `http://eval-proxy:8080/r/${runKey}/${spec.model}`;
  if (AGENTS[spec.agent].bin === "pi") {
    const dir = join(home, ".pi/agent");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "models.json"), JSON.stringify({
      providers: {
        [PROVIDER]: {
          baseUrl, api: "anthropic-messages", apiKey: "sandbox-placeholder", authHeader: true,
          models: [{
            id: modelId, reasoning: true, input: ["text", "image"], contextWindow: CONTEXT_WINDOW, maxTokens: MAX_TOKENS,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compat: { forceAdaptiveThinking: true },
          }],
        },
      },
    }, null, 2));
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ enableInstallTelemetry: false }, null, 2));
  } else {
    const dir = join(home, ".omp/agent");
    mkdirSync(dir, { recursive: true });
    const ref = `${PROVIDER}/${modelId}:${THINKING}`;
    // JSON is valid YAML
    writeFileSync(join(dir, "models.yml"), JSON.stringify({
      providers: {
        [PROVIDER]: {
          baseUrl, api: "anthropic-messages", apiKey: "sandbox-placeholder", auth: "apiKey", authHeader: true, disableStrictTools: true,
          models: [{
            id: modelId, name: modelId, reasoning: true, input: ["text", "image"], contextWindow: CONTEXT_WINDOW, maxTokens: MAX_TOKENS,
            thinking: { mode: "anthropic-adaptive", efforts: ["low", "high", "max"], defaultLevel: THINKING },
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          }],
        },
      },
    }, null, 2));
    writeFileSync(join(dir, "config.yml"), JSON.stringify({
      setupVersion: 3,
      startup: { setupWizard: false },
      modelRoles: Object.fromEntries(["default", "smol", "slow", "plan", "task"].map((r) => [r, ref])),
    }, null, 2));
  }
}

export function agentCommand(spec) {
  const model = `${PROVIDER}/${MODELS[spec.model]}`;
  return AGENTS[spec.agent].bin === "pi"
    ? ["pi", "--mode", "rpc", "--offline", "--model", model, "--thinking", THINKING]
    : ["omp", "--mode", "rpc-ui", "--no-title", "--approval-mode=yolo", `--model=${model}`, `--thinking=${THINKING}`];
}
