/**
 * Claude CLI — spawn `claude` 子进程 + 流式 JSON 解析。
 *
 * 核心责任：
 *   - 启动 `claude -p "<query>" --output-format stream-json --include-partial-messages`
 *   - 监听 stdout 行，解析每行 JSON 事件
 *   - 暴露事件钩子：onEvent / onToolUse / onTextDelta / onDone
 *   - 30 min 硬超时，超时 SIGKILL 子进程
 *   - 临时 command 文件机制：让子 Agent 通过 `.claude/commands/<skill-name>-<uuid>.md`
 *     引用某个 skill；finally 阶段清理
 *
 * 通过 `IClaudeCli` 接口注入策略，**测试与上层模块都依赖接口而非具体实现**，
 * 避免直接 spawn 真子进程。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

export interface ClaudeStreamEvent {
  type: string;
  /** 任意子字段；不同 event 类型携带不同 payload。 */
  [key: string]: unknown;
}

export interface ClaudeRunOptions {
  query: string;
  /**
   * 注入到子 Agent 的 skill 目录路径。本模块会在 projectRoot 下临时创建
   * `.claude/commands/<skill-name>-<uuid>.md`，引用该 skill 的 SKILL.md，
   * 子 Agent 通过 /命令 触发使用。
   */
  skillDir?: string;
  /** 子进程的 cwd；通常即用户项目根。 */
  projectRoot: string;
  /** 硬超时（毫秒）；默认 30 min。 */
  timeoutMs?: number;
  /** 额外的 CLI 参数（少用，谨慎传入）。 */
  extraArgs?: string[];
  /** 子进程二进制名；默认 'claude'，测试可注入。 */
  bin?: string;
  /** 事件钩子 — 每条 stream-json 行一次。 */
  onEvent?: (ev: ClaudeStreamEvent) => void;
}

export interface ClaudeRunResult {
  /** 是否检测到 Skill 工具被触发并命中目标 skill 名。 */
  triggered: boolean;
  /** 收集到的所有事件（有限大小，见 cap）。 */
  events: ClaudeStreamEvent[];
  /** 拼接的全部 text 输出。 */
  text: string;
  /** 子进程退出码。 */
  exitCode: number | null;
  /** wall-clock 秒。 */
  wallClockSeconds: number;
  /** 是否因超时被强杀。 */
  timedOut: boolean;
}

/** 抽象出的 CLI 接口，便于测试注入 stub。 */
export interface IClaudeCli {
  run(opts: ClaudeRunOptions): Promise<ClaudeRunResult>;
}

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_EVENTS_CAP = 5000; // 防止异常输出爆内存

export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`claude subprocess exceeded timeout (${ms} ms)`);
    this.name = 'TimeoutError';
  }
}

/**
 * 为 skill 写一份临时 command 文件，使其在子 Agent 视角可通过 /命令 引用。
 * 返回临时文件的绝对路径与一个 cleanup 回调。
 */
export function writeTempCommandFile(opts: {
  projectRoot: string;
  skillDir: string;
}): { commandFile: string; commandName: string; cleanup: () => void } {
  const skillMd = path.join(opts.skillDir, 'SKILL.md');
  if (!fs.existsSync(skillMd)) {
    throw new Error(`writeTempCommandFile: SKILL.md not found at ${skillMd}`);
  }
  const skillName = path.basename(opts.skillDir);
  const uuid = randomUUID().slice(0, 8);
  const commandName = `${skillName}-${uuid}`;
  const cmdDir = path.join(opts.projectRoot, '.claude', 'commands');
  fs.mkdirSync(cmdDir, { recursive: true });
  const commandFile = path.join(cmdDir, `${commandName}.md`);

  // 简单引用：把 SKILL.md 内容直接 inline 进去，附路径标识。
  const skillBody = fs.readFileSync(skillMd, 'utf-8');
  const commandBody = [
    `<!-- temp command for skill ${skillName} (run-scoped) -->`,
    skillBody,
  ].join('\n');
  fs.writeFileSync(commandFile, commandBody, 'utf-8');

  return {
    commandFile,
    commandName,
    cleanup: () => {
      try {
        if (fs.existsSync(commandFile)) fs.unlinkSync(commandFile);
      } catch {
        // 静默：清理失败不影响主流程
      }
    },
  };
}

/**
 * 解析单行 JSON 事件，失败返回 null（上层可记录但不崩溃）。
 */
export function parseStreamLine(line: string): ClaudeStreamEvent | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as ClaudeStreamEvent;
  } catch {
    return null;
  }
}

/**
 * 判断某事件是否表示 Skill 工具被调用并命中 commandName。
 *
 * 兼容多种事件形态：
 *   - { type: 'tool_use', name: 'Skill', input: { command: '...commandName...' } }
 *   - { type: 'content_block_start', content_block: { type: 'tool_use', name: 'Skill', input: {...} } }
 */
export function isSkillTrigger(
  ev: ClaudeStreamEvent,
  commandName: string,
): boolean {
  const candidates: ClaudeStreamEvent[] = [];
  candidates.push(ev);
  const cb = ev.content_block;
  if (cb !== undefined && typeof cb === 'object' && cb !== null) {
    candidates.push(cb as ClaudeStreamEvent);
  }
  for (const c of candidates) {
    if (c.type !== 'tool_use') continue;
    if (c.name !== 'Skill') continue;
    const input = c.input;
    if (typeof input === 'string' && input.includes(commandName)) return true;
    if (input !== null && typeof input === 'object') {
      // 在 input 任意字段值中搜索 commandName
      for (const v of Object.values(input as Record<string, unknown>)) {
        if (typeof v === 'string' && v.includes(commandName)) return true;
      }
    }
  }
  return false;
}

/** 从事件中提取文本增量（兼容 text_delta / content_block_delta 等）。 */
export function extractText(ev: ClaudeStreamEvent): string {
  if (ev.type === 'text' && typeof ev.text === 'string') return ev.text;
  const delta = ev.delta;
  if (delta !== null && typeof delta === 'object') {
    const d = delta as Record<string, unknown>;
    if (typeof d.text === 'string') return d.text;
  }
  if (ev.type === 'content_block_start') {
    const cb = ev.content_block as Record<string, unknown> | undefined;
    if (cb !== undefined && typeof cb.text === 'string') return cb.text;
  }
  return '';
}

/**
 * 真实的 spawn-based 实现。生产代码路径走这里；测试可注入 ClaudeCliStub。
 */
export class SpawnClaudeCli implements IClaudeCli {
  async run(opts: ClaudeRunOptions): Promise<ClaudeRunResult> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const bin = opts.bin ?? 'claude';

    let commandName = '';
    let cleanupCmd: (() => void) | null = null;
    if (opts.skillDir !== undefined) {
      const tmp = writeTempCommandFile({
        projectRoot: opts.projectRoot,
        skillDir: opts.skillDir,
      });
      commandName = tmp.commandName;
      cleanupCmd = tmp.cleanup;
    }

    const args = [
      '-p',
      opts.query,
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      ...(opts.extraArgs ?? []),
    ];

    const start = Date.now();
    const child: ChildProcess = spawn(bin, args, {
      cwd: opts.projectRoot,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);

    const events: ClaudeStreamEvent[] = [];
    const textParts: string[] = [];
    let triggered = false;
    let buffer = '';

    const onLine = (line: string): void => {
      const ev = parseStreamLine(line);
      if (ev === null) return;
      if (events.length < MAX_EVENTS_CAP) events.push(ev);
      const txt = extractText(ev);
      if (txt.length > 0) textParts.push(txt);
      if (commandName.length > 0 && !triggered) {
        if (isSkillTrigger(ev, commandName)) triggered = true;
      }
      opts.onEvent?.(ev);
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      buffer += chunk.toString('utf-8');
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        onLine(line);
      }
    });

    const exitCode: number | null = await new Promise((resolve) => {
      child.on('close', (code) => resolve(code));
      child.on('error', () => resolve(null));
    });

    clearTimeout(timer);
    if (buffer.length > 0) onLine(buffer);
    cleanupCmd?.();

    return {
      triggered,
      events,
      text: textParts.join(''),
      exitCode,
      wallClockSeconds: (Date.now() - start) / 1000,
      timedOut,
    };
  }
}
