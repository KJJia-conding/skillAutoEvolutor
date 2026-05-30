# skill-evol

> Skill self-evolution pipeline (TypeScript) — bootstrap, iterate and ship Claude Code skills with a deployment-grounded feedback loop.

`skill-evol` 是一条**通用 Skill 自进化流水线**，把"写 skill → 跑评测 → 改进 skill"做成无人值守的闭环：

- **双管道**：线性管道（简单变更）+ 迭代管道（[SkillEvolver 论文](https://arxiv.org/abs/2605.10500) 四阶段：理解 → 迭代 → 终稿 → 验证）
- **双重门控**：量化质量门（new_case / regression / delta）+ 9 项独立审计
- **双入口**：本地 CLI（`bootstrap` / `iterate` / `run`）+ 可选 change-request HTTP 轮询
- **部署接地**：策略 trial 通过 Claude Code 子进程隔离会话，反馈来自真实使用而非自我反思
- **完整防御性安全网**：原子状态机、僵尸检测、`.rolled_back` 单向闭锁、skill 结构守护、备份隔离、失败历史回灌

> **现状**：项目骨架已就位，模块按 `docs/plans/2026-05-30-001-feat-skill-evol-pipeline-plan.md` 中 23 个 Implementation Units 增量实现。

## 快速开始

```bash
pnpm install
pnpm test           # vitest 跑所有单测
pnpm typecheck      # 仅类型检查
pnpm cli --help     # tsx 跑 CLI（开发模式）
```

## 命令速览（规划中，逐 Unit 落地）

| 命令 | 说明 | 状态 |
|------|------|------|
| `skill-evol bootstrap --task <md> --samples <dir> --skill-name <name>` | 从 0 引导一个新 skill（R=0） | 计划 Unit 21 |
| `skill-evol iterate --skill <dir> --intent <text>` | 迭代优化已有 skill | 计划 Unit 21 |
| `skill-evol run --once` | 拉一条 CR 跑一次 | 计划 Unit 21 |
| `skill-evol daemon` | 守护进程按 cron 轮询 CR | 计划 Unit 21 |
| `skill-evol force-unlock --run-id <id>` | 解除 `.rolled_back` 闭锁 | 计划 Unit 6 |

## 配置

默认配置见 [`config/default.yaml`](./config/default.yaml)。环境变量前缀 `SKILL_EVOL_`，**用双下划线 `__` 分隔嵌套字段**（单下划线保留作为键名内部分隔符，如 `audit_checks`）。

```bash
SKILL_EVOL_ITERATION__ROUNDS=3                       # 覆盖 iteration.rounds
SKILL_EVOL_LLM__MODEL=claude-opus-4-9                # 覆盖 llm.model
SKILL_EVOL_QUALITY_GATE__PASS_RATES__NEW_CASE=0.9    # 覆盖 quality_gate.pass_rates.new_case
```

需要 Anthropic API key：

```bash
export ANTHROPIC_API_KEY=sk-...
```

## 目录布局

```
skill_evol/
├── config/default.yaml      # 默认配置
├── src/
│   ├── cli.ts               # commander CLI 入口
│   ├── index.ts             # 库导出
│   ├── types/               # zod schemas + 推导类型
│   ├── core/                # config / logger / state / skill-io / backup / llm-client
│   ├── stages/              # 各阶段模块（modifier / strategy / contrast / patcher / auditor ...）
│   ├── pipelines/           # 线性 + 迭代管道编排
│   ├── publishers/          # 发布插件接口
│   ├── transports/          # change-poller HTTP 集成
│   ├── reporters/           # 阶段产物 + REPORT.md
│   └── bootstrap/           # R=0 引导
├── tests/                   # vitest 单测 + 集成测
├── docs/
│   ├── brainstorms/         # 需求文档
│   └── plans/               # 实施计划
└── runs/                    # 运行时产物（gitignore）
```

## 引用

- Zhang et al. **SkillEvolver: Skill Learning as a Meta-Skill**. arXiv:2605.10500v1, 2026.

## License

TBD
