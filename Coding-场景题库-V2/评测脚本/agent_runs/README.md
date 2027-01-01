# 真实 Agent 评测运行器

在隔离容器里用 pi / omp 跑题库，再单独评分。矩阵见 `matrix.mjs`：`pi`、`omp`、`omp-plan`（omp 原生 plan mode）× 有/无 `AGENTS.md` × 模型。

```bash
export EVAL_OUT=/绝对路径/agent-eval            # 结果目录，放在仓库外
export EVAL_SECRETS=/绝对路径/env               # 含 ANTHROPIC_BASE_URL、ANTHROPIC_AUTH_TOKEN

# 1. 镜像：先按题库 README 构建 coding-cases:py 和 coding-cases:b4；构建目录需有 omp v19.9.1 的 Linux 二进制，命名为 omp
docker build -t coding-eval:agents -f Dockerfile <含 omp 的目录>

# 2. 启动代理（唯一持有密钥的容器）和无外网的内部网络
./infra.sh up

# 3. 运行（可断点续跑，可用 --tasks/--agents/--arms/--models 过滤）、评分、汇总
node run.mjs --jobs 6
node grade.mjs            # --force 统一重评
node summary.mjs          # summary.json、runs.csv、tables.md
node existing_suite.mjs   # 附加证据：T3/T4 是否破坏仓库原有测试，不计分

# 4. 结束
./infra.sh down
```

- **隔离**：agent 容器只挂载当次发题目录和一个全新的主目录，只能访问代理；题目文件、答案、评分脚本和密钥都不在容器内。候选代码评分在另一个无网络容器里执行。
- **交互**：S1 由模拟用户应答（含 omp 的 `ask` 表单），S2 逐阶段发题；其他题 agent 一提问就结束，记为 `stopped_asking`。`omp-plan` 每题先 `/plan on`，收到原生计划审批时先存快照再固定回复批准；F2 按批准前的快照评分。
- **故障**：网关瞬时错误由代理重试；整次失败记为 `infra_error` 并最多重跑 3 次，所有尝试都保留。密钥或额度错误会停下整个矩阵，修复后重跑同一命令即可续跑。
- **测其他版本的 `AGENTS.md`**：`infra.sh up` 和 `run.mjs` 都设置 `EVAL_AGENTS_MD=/绝对路径`，用 `--arms AgentsMd`，并换一个新的 `EVAL_OUT`。
- **换服务商**：上游模型名在 `proxy.mjs` 的 `UPSTREAM_NAMES` 中映射，agent 侧配置不变；每个请求都记录服务地址和返回型号。
