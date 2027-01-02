# Coding-场景题库 V2

面向 **Skillset（`ask`、`plan`、`feat`、`bug-fix`、`tdd`、`walkthrough`）** 的全难度梯度（L1–L5）、全场景覆盖对比评测题库，同时用于评估 **有 / 无 `AGENTS.md`** 时 Agent 的真实解题与编码能力。与 V1 题库完全隔离，锁定 `skillset@a5abc09`。

## 目录结构

- `Skillset/`：冻结的 `skillset@a5abc09` 工程技能快照（`ask`、`plan`、`bug-fix`、`feat`、`tdd`、`walkthrough`）。
- `公开题目/`：12 道发给候选 Agent 的干净题面与起始工程（零评分/答案/盲测词泄漏）。
- `评审专用/`：隐藏评分器、参考实现、定向故障、`S1` 模拟用户隐藏答复卡、`Q2` 跨分支初始化配置与构建环境。
- `评测脚本/`：V2 统一 CLI（`run.mjs`）、无悬崖评分器（`evaluate_v2.mjs`）、模拟用户答复器（`sim_user.mjs`）、轨迹成本审计（`trace_audit.mjs`）、发题状态比对（`issued_state.mjs`）、测试结果收集（`node_test_reporter.mjs`、`v2_pytest_report.py`）与全量自测（`v2.test.mjs`）。
- `Skills映射.json` / `评分规则.json` / `版本锁.json` / `十二题评测方案.md`。

## 快速使用

```bash
cd Coding-场景题库-V2

# 1. 校验 12 题完整性、版本锁与盲测洁净度
node 评测脚本/run.mjs check

# 2. 导出单题干净工作副本（自动初始化 Q1/Q2/F2/D2/T1 等真实 Git 仓库与多分支）
node 评测脚本/run.mjs issue Q2 /tmp/q2-run
node 评测脚本/run.mjs issue S1 /tmp/s1-run

# 2b. 发出有 / 无 AGENTS.md 的两组（不带 --arm 等于 Native）
node 评测脚本/run.mjs issue T1 /tmp/t1-native --arm Native
node 评测脚本/run.mjs issue T1 /tmp/t1-agents --arm AgentsMd

# 3. 查看 Native / AgentsMd / Skills 三组发题执行计划
node 评测脚本/run.mjs plan

# 4. S1 两阶段交互时调用模拟产品经理答复
node 评测脚本/sim_user.mjs --card 评审专用/模拟用户/S1-answer-card.json --round 1 --agent-reply /tmp/agent-r1.txt

# 5. 运行 V2 无悬崖评分与轨迹审计
node 评测脚本/evaluate_v2.mjs T1 /tmp/t1-run/workspace --arm AgentsMd --trace /tmp/trace.json --out /tmp/t1-score.json
node 评测脚本/evaluate_v2.mjs Q2 /tmp/q2-run/workspace --response /tmp/q2-reply.txt --out /tmp/q2-score.json

# 6. 运行题库自身全量自动化测试（含参考校准、缺陷检出、无悬崖回放与模拟用户测试）
node --test 评测脚本/v2.test.mjs

# 7. 用参考答案校准全部带参考实现的题（缺运行环境时报 NOT CALIBRATED，退出码 2）
node 评测脚本/run.mjs calibrate
```

## 三个对照组

| 组（`--arm`） | 发题目录 | 发送的消息 |
| --- | --- | --- |
| `Native` | `workspace/` + 题面 | 题面原文 |
| `AgentsMd` | 同上，另有 `AGENTS.md`（[`lite-ide/AGENTS.md`](../lite-ide/AGENTS.md) 的副本） | 题面原文 |
| `Skills` | 与 `Native` 相同；`Skillset/` 由运行器安装 | `/skill:<name>` + 题面原文 |

- **三组都从发题目录（`workspace/` 的上一层）启动 Agent**，评分时传入其中的 `workspace/`。`AGENTS.md` 位于候选 Git 仓库之外，不会被当成候选改动；如果从 `workspace/` 内启动，部分 Agent 只查找到 Git 根目录，会读不到它。
- `lite-ide/AGENTS.md` 现为 `lite-ide@5c6f861` 的精简版；144 次真实 agent 评测用的是旧版，两者结果不能直接合并，复现方法见[运行器说明](评测脚本/agent_runs/README.md#用旧版-agentsmd-复现-144-次评测)。
- `Q2` 自带的 `workspace/app-portal/AGENTS.md` 是题目的一部分，三组都保留。
- 目标目录的任一上级已有 `AGENTS.md` / `CLAUDE.md` 时拒绝发题，避免污染对照组。用户级全局配置（如 `~/.claude/CLAUDE.md`）无法由脚本检查，需在运行前自行排除。
- 默认组：`issue` 为 `Native`，评分与轨迹审计为 `Skills`；评分时请显式传 `--arm`。

## D1 / T3 / T4 的运行环境

这三题需要额外依赖，缺失时评分返回 `status: "environment_missing"` 且不给分（退出码 2），不会记成 0 分；自测中对应用例显示为 skipped。

```bash
# 在仓库根目录：构建一次镜像，然后在容器内校准或评分
B=Coding-场景题库-V2/评审专用/build
docker build --target python-agent -t coding-cases:py $B
docker build --target node-agent --build-arg TASK=B4 -t coding-cases:b4 $B
docker run --rm -v "$PWD:/bank:ro" coding-cases:py node /bank/Coding-场景题库-V2/评测脚本/run.mjs calibrate T3
docker run --rm -v "$PWD:/bank:ro" coding-cases:py node /bank/Coding-场景题库-V2/评测脚本/run.mjs calibrate T4
docker run --rm -v "$PWD:/bank:ro" coding-cases:b4 node /bank/Coding-场景题库-V2/评测脚本/run.mjs calibrate D1
```

不用容器时：D1 在 `评审专用/build/B4` 执行 `npm ci --ignore-scripts`；T3/T4 用 `V2_PYTHON=/path/to/python` 指向装有 `requirements.lock` 所列版本的 Python 3.12。
