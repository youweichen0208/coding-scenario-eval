# Coding-场景题库 V2

面向 **Skillset（`ask`、`plan`、`feat`、`bug-fix`、`tdd`、`walkthrough`）** 的全难度梯度（L1–L5）、全场景覆盖对比评测题库。与 V1 题库完全隔离，锁定 `skillset@a5abc09`。

## 目录结构

- `Skillset/`：冻结的 `skillset@a5abc09` 工程技能快照（`ask`、`plan`、`bug-fix`、`feat`、`tdd`、`walkthrough`）。
- `公开题目/`：12 道发给候选 Agent 的干净题面与起始工程（零评分/答案/盲测词泄漏）。
- `评审专用/`：隐藏评分器、参考实现、定向故障、`S1` 模拟用户隐藏答复卡、`Q2` 跨分支初始化配置与构建环境。
- `评测脚本/`：V2 统一 CLI（`run.mjs`）、无悬崖评分器（`evaluate_v2.mjs`）、模拟用户答复器（`sim_user.mjs`）、轨迹成本审计（`trace_audit.mjs`）与全量自测（`v2.test.mjs`）。
- `Skills映射.json` / `评分规则.json` / `版本锁.json` / `十二题评测方案.md`。

## 快速使用

```bash
cd Coding-场景题库-V2

# 1. 校验 12 题完整性、版本锁与盲测洁净度
node 评测脚本/run.mjs check

# 2. 导出单题干净工作副本（自动初始化 Q1/Q2/F2/D2/T1 等真实 Git 仓库与多分支）
node 评测脚本/run.mjs issue Q2 /tmp/q2-run
node 评测脚本/run.mjs issue S1 /tmp/s1-run

# 3. 查看 Native vs Skills 发题执行计划
node 评测脚本/run.mjs plan

# 4. S1 两阶段交互时调用模拟产品经理答复
node 评测脚本/sim_user.mjs --card 评审专用/模拟用户/S1-answer-card.json --round 1 --agent-reply /tmp/agent-r1.txt

# 5. 运行 V2 无悬崖评分与轨迹审计
node 评测脚本/evaluate_v2.mjs T1 /tmp/t1-run/workspace --trace /tmp/trace.json --out /tmp/t1-score.json
node 评测脚本/evaluate_v2.mjs Q2 /tmp/q2-run/workspace --response /tmp/q2-reply.txt --out /tmp/q2-score.json

# 6. 运行题库自身全量自动化测试（含参考校准、缺陷检出、无悬崖回放与模拟用户测试）
node --test 评测脚本/v2.test.mjs
```
