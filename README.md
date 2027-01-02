# coding-scenario-eval

Coding Agent 场景评测资产归档仓库，汇集 **Coding-场景题库-V2** 与 **Lite IDE Workspace 默认 `AGENTS.md`** 模板。

## 目录结构

- [`Coding-场景题库-V2/`](./Coding-场景题库-V2/README.md)：全难度梯度（L1–L5）、12 题场景评测题库（含公开题目、评审专用评分器/参考实现/缺陷/模拟用户答复卡、V2 评测与审计脚本、`版本锁.json`），支持 Native / AgentsMd / Skills 三组对照。
- [`lite-ide/AGENTS.md`](./lite-ide/AGENTS.md)：Lite IDE 创建 Workspace 时自动生成的工程协作指南模板（源自 `lite-ide@5c6f861` 的 `server/workspace-agents-template.ts`），即 `AgentsMd` 组的被测对象；同步新版本后需运行 `run.mjs lock`。144 次真实 agent 评测用的是旧版（`lite-ide@80274b3`），复现方法见[运行器说明](./Coding-场景题库-V2/评测脚本/agent_runs/README.md#用旧版-agentsmd-复现-144-次评测)。

## 快速校验

```bash
# 校验 12 题完整性、盲测洁净度与 SHA-256 版本锁
node Coding-场景题库-V2/评测脚本/run.mjs check

# 运行 V2 题库自动化自测
node --test Coding-场景题库-V2/评测脚本/v2.test.mjs
```
