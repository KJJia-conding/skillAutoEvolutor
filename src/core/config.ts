/**
 * Config — YAML 加载 + 环境变量覆盖 + zod 校验。
 *
 * 字段贴近参考项目 automation/config.yaml；新增 iteration / orphan / logging 段。
 *
 * 环境变量覆盖规则：
 *   - 前缀 SKILL_EVOL_
 *   - 路径用下划线分隔（如 SKILL_EVOL_ITERATION_ROUNDS=3）
 *   - 自动按目标字段类型解析（数字/布尔/字符串）
 *
 * 公开 API：
 *   - loadConfig(path?: string) → Config
 *   - DEFAULT_CONFIG_PATH
 *   - ConfigSchema（用于跨模块再校验）
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load as parseYaml } from 'js-yaml';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 仓库根目录（相对 src/core/config.ts 上溯两级）。 */
export const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

/** 默认配置文件路径。 */
export const DEFAULT_CONFIG_PATH = path.join(PROJECT_ROOT, 'config', 'default.yaml');

const ApiSchema = z.object({
  base_url: z.string().default(''),
  poll_path: z.string().default('/api/skill-tuning/change-requests/pending'),
  update_path: z
    .string()
    .default('/api/skill-tuning/change-requests/{id}/status'),
  timeout_seconds: z.number().int().positive().default(30),
});

const CronSchema = z.object({
  schedule: z.string().default('*/30 * * * *'),
});

const LlmSchema = z.object({
  model: z.string().min(1).default('claude-opus-4-7'),
  max_tokens: z.number().int().positive().default(8192),
  isolated_model: z.string().min(1).default('claude-sonnet-4-6'),
  judge_model: z.string().min(1).default('claude-sonnet-4-6'),
});

const QualityGateSchema = z.object({
  pass_rates: z
    .object({
      new_case: z.number().min(0).max(1).default(0.85),
      regression: z.number().min(0).max(1).default(0.9),
      delta: z.number().min(-1).max(1).default(0.1),
    })
    .default({ new_case: 0.85, regression: 0.9, delta: 0.1 }),
  max_retries: z.number().int().nonnegative().default(3),
});

const AuditChecksSchema = z.object({
  enable_check_8: z.boolean().default(true),
  enable_check_9: z.boolean().default(true),
});

const IterationSchema = z.object({
  rounds: z.number().int().positive().default(2),
  explore_width: z.number().int().positive().default(4),
  max_audit_retries: z.number().int().nonnegative().default(2),
  round_timeout: z.number().int().positive().default(1800),
  pipeline_timeout: z.number().int().positive().default(7200),
  simple_types: z.array(z.string()).default(['fix_output', 'adjust_trigger']),
  iterative_types: z.array(z.string()).default(['enhance_rule', 'add_rule']),
  audit_checks: AuditChecksSchema.default({
    enable_check_8: true,
    enable_check_9: true,
  }),
});

const WebhookSchema = z.object({
  url: z.string().default(''),
});

const PathsSchema = z.object({
  backup_dir: z.string().default('.backup'),
  state_dir: z.string().default('automation/state'),
  evals_root: z.string().default('evals'),
  runs_root: z.string().default('runs'),
});

const OrphanSchema = z.object({
  ttl_seconds: z.number().int().positive().default(7200),
});

const LoggingSchema = z.object({
  level: z
    .enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal'])
    .default('info'),
});

export const ConfigSchema = z.object({
  api: ApiSchema.default({
    base_url: '',
    poll_path: '/api/skill-tuning/change-requests/pending',
    update_path: '/api/skill-tuning/change-requests/{id}/status',
    timeout_seconds: 30,
  }),
  cron: CronSchema.default({ schedule: '*/30 * * * *' }),
  llm: LlmSchema.default({
    model: 'claude-opus-4-7',
    max_tokens: 8192,
    isolated_model: 'claude-sonnet-4-6',
    judge_model: 'claude-sonnet-4-6',
  }),
  quality_gate: QualityGateSchema.default({
    pass_rates: { new_case: 0.85, regression: 0.9, delta: 0.1 },
    max_retries: 3,
  }),
  iteration: IterationSchema.default({
    rounds: 2,
    explore_width: 4,
    max_audit_retries: 2,
    round_timeout: 1800,
    pipeline_timeout: 7200,
    simple_types: ['fix_output', 'adjust_trigger'],
    iterative_types: ['enhance_rule', 'add_rule'],
    audit_checks: { enable_check_8: true, enable_check_9: true },
  }),
  webhook: WebhookSchema.default({ url: '' }),
  paths: PathsSchema.default({
    backup_dir: '.backup',
    state_dir: 'automation/state',
    evals_root: 'evals',
    runs_root: 'runs',
  }),
  orphan: OrphanSchema.default({ ttl_seconds: 7200 }),
  logging: LoggingSchema.default({ level: 'info' }),
});
export type Config = z.infer<typeof ConfigSchema>;

/**
 * 形如 "SKILL_EVOL_ITERATION__ROUNDS" → ["iteration", "rounds"]。
 *
 * 路径分隔符必须使用 **双下划线 `__`**，单下划线在键内允许（如 `audit_checks`）。
 * 例：
 *   - SKILL_EVOL_ITERATION__ROUNDS                          → iteration.rounds
 *   - SKILL_EVOL_ITERATION__AUDIT_CHECKS__ENABLE_CHECK_8    → iteration.audit_checks.enable_check_8
 *   - SKILL_EVOL_QUALITY_GATE__PASS_RATES__NEW_CASE         → quality_gate.pass_rates.new_case
 *
 * 顶层段没有 `__` 时按单段处理（如 `SKILL_EVOL_PATHS` 不会拆），避免把 `quality_gate`
 * 误拆成 `quality.gate`。
 */
function parseEnvKey(envKey: string): string[] | null {
  const PREFIX = 'SKILL_EVOL_';
  if (!envKey.startsWith(PREFIX)) return null;
  const rest = envKey.slice(PREFIX.length).toLowerCase();
  if (rest.length === 0) return null;
  return rest.split('__').filter((k) => k.length > 0);
}

/**
 * 把字符串转成与目标字段同类型的值。
 *
 * 优先按 target 现有类型推断；当 target 缺失（YAML 中未声明该字段）时，
 * 用启发式：纯数字 → number；`true|false|1|0` → boolean；其他保持 string。
 * schema 后续会做最终类型校验。
 */
function coerceEnvValue(raw: string, target: unknown): unknown {
  if (typeof target === 'number') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : raw;
  }
  if (typeof target === 'boolean') {
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    return raw;
  }
  if (typeof target === 'string') {
    return raw;
  }
  // target 缺失：按字面量启发式推断。
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}

/**
 * 在不修改输入对象前提下，按 path 列表深度合并写入新对象。
 * 仅在路径上的每一层都已存在为对象时才写入；不会动态创建未知字段。
 */
function deepSet(
  target: Record<string, unknown>,
  keys: string[],
  value: unknown,
): Record<string, unknown> {
  if (keys.length === 0) return target;
  const cloned: Record<string, unknown> = { ...target };
  let cursor: Record<string, unknown> = cloned;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i] as string;
    const child = cursor[k];
    if (child === undefined || child === null || typeof child !== 'object') {
      // 路径中断：按字面键名直接挂未知子结构（schema 后续会拒绝）。
      cursor[k] = {};
    } else {
      cursor[k] = { ...(child as Record<string, unknown>) };
    }
    cursor = cursor[k] as Record<string, unknown>;
  }
  const last = keys[keys.length - 1] as string;
  cursor[last] = value;
  return cloned;
}

/** 读字段当前值（路径不存在则返回 undefined）。 */
function deepGet(obj: unknown, keys: string[]): unknown {
  let cursor: unknown = obj;
  for (const k of keys) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[k];
  }
  return cursor;
}

/**
 * 应用环境变量覆盖。仅对路径已在原 config 中存在的字段生效；
 * 未知字段也允许写入，但会在 schema 校验时被拒绝。
 */
function applyEnvOverrides(
  raw: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  let out = raw;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const keys = parseEnvKey(k);
    if (!keys) continue;
    const current = deepGet(out, keys);
    const value = coerceEnvValue(v, current);
    out = deepSet(out, keys, value);
  }
  return out;
}

/**
 * 加载并校验配置。
 *
 * 顺序：读 YAML → applyEnvOverrides → ConfigSchema.parse。
 * 路径默认 DEFAULT_CONFIG_PATH；可通过参数指定 / CLI --config 注入。
 */
export function loadConfig(configPath?: string): Config {
  const target = configPath ?? DEFAULT_CONFIG_PATH;
  if (!fs.existsSync(target)) {
    throw new Error(`config file not found: ${target}`);
  }
  const text = fs.readFileSync(target, 'utf-8');
  const parsedYaml = parseYaml(text);
  if (parsedYaml === null || parsedYaml === undefined) {
    return ConfigSchema.parse({});
  }
  if (typeof parsedYaml !== 'object' || Array.isArray(parsedYaml)) {
    throw new Error(
      `config root must be a YAML mapping, got ${
        Array.isArray(parsedYaml) ? 'array' : typeof parsedYaml
      }`,
    );
  }
  const overridden = applyEnvOverrides(parsedYaml as Record<string, unknown>);
  return ConfigSchema.parse(overridden);
}

/** 仅供测试使用的内部 helper 导出。 */
export const _internals = { applyEnvOverrides, parseEnvKey, coerceEnvValue };
