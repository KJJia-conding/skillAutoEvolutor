# skill-evol

> Skill self-evolution pipeline (TypeScript) — bootstrap, iterate and ship Claude Code skills with a deployment-grounded feedback loop.

`skill-evol` 是一条**通用 Skill 自进化流水线**，把"写 skill → 跑评测 → 改进 skill"做成无人值守的闭环：

- **双管道**：线性管道（简单变更）+ 迭代管道（[SkillEvolver 论文](https://arxiv.org/abs/2605.10500) 四阶段：理解 → 迭代 → 终稿 → 验证）
- **双重门控**：量化质量门（new_case / regression / delta）+ 9 项独立审计
- **双入口**：本地 CLI（`bootstrap` / `iterate` / `run`）+ 可选 change-request HTTP 轮询
- **部署接地**：策略 trial 通过 Claude Code 子进程隔离会话，反馈来自真实使用而非自我反思
- **完整防御性安全网**：原子状态机、僵尸检测、`.rolled_back` 单向闭锁、skill 结构守护、备份隔离、失败历史回灌

> **现状**：23 个 Implementation Units 全部落地（见 `docs/plans/2026-05-30-001-feat-skill-evol-pipeline-plan.md`）。当前测试套件 250+ tests，单元 + 集成 + smoke 全绿。

## 快速开始

```bash
pnpm install
pnpm test           # vitest 跑所有单测 + 集成测
pnpm typecheck      # 仅类型检查
pnpm cli --help     # tsx 跑 CLI（开发模式）
pnpm build          # 编译到 dist/
```

## 命令速览

| 命令 | 说明 |
|------|------|
| `skill-evol bootstrap --task <md> --samples <dir> --skill-name <name> [--out <dir>]` | 从 0 引导一个新 skill（R=0），不依赖 CR API |
| `skill-evol iterate --skill <dir> --intent <text> [--type enhance_rule\|add_rule]` | 直接迭代优化已有 skill |
| `skill-evol run --once` | 拉一条 CR 跑一次（CR API base_url 留空时本地走 NoopPoller） |
| `skill-evol daemon` | 长驻进程，按 cron 轮询 CR |
| `skill-evol force-unlock --run-id <id>` | 解除 `.rolled_back` 闭锁 |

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

## 架构概览

```
入口         orchestrator          阶段模块（src/stages）          安全网（src/core）
─────        ─────────────         ────────────────────             ─────────────────
CLI / CR ──► routeByChangeType ──► linear:                        atomic state machine
                                     skill-modifier               + skill-io 结构守护
                                     eval-runner                  + backup + .rolled_back
                                     quality-gate                 + 失败历史回灌
                                                                  + LlmClient 隔离调用
                                   iterative (论文四阶段):
                                     strategy-generator (K 多样化)
                                     strategy-executor (隔离子 Agent trial)
                                     trace-analyzer    (Δ 抽取)
                                     skill-patcher     (Δ → 不可变 patch)
                                     auditor           (9 项独立审计)
                                     finalize          (评分选 v* + violations→Δ)
                                   ↓
                                   reporters: iter-N artifacts + REPORT.md
```

## License

TBD
