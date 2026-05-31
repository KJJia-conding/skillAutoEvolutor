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
  /** spawn 启动失败信息（ENOENT / EACCES / EINVAL 等）；正常调用为 undefined。 */
  spawnError?: string;
  /** 子进程 stderr 前 4KB；正常调用为 undefined。 */
  stderr?: string;
}

/** 抽象出的 CLI 接口，便于测试注入 stub。 */
export interface IClaudeCli {
  run(opts: ClaudeRunOptions): Promise<ClaudeRunResult>;
}

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_EVENTS_CAP = 5000; // 防止异常输出爆内存

/**
 * 在 PATH 上解析二进制完整路径。Windows 下 npm/winget shim 是 .cmd，
 * Node.spawn 不开 shell 时不会自动追加后缀；这里手工尝试常见后缀。
 *
 * 找到则返回绝对路径；找不到返回 null。
 */
export function resolveBin(name: string): string | null {
  const isWin = process.platform === 'win32';
  const exts = isWin
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.toLowerCase())
    : [''];
  // 已带后缀 / 已是绝对路径
  if (path.isAbsolute(name) && fs.existsSync(name)) return name;

  const dirs = (process.env.PATH ?? '').split(path.delimiter);
  for (const dir of dirs) {
    if (dir.length === 0) continue;
    for (const ext of exts) {
      const cand = path.join(dir, `${name}${ext}`);
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
      } catch {
        // continue
      }
    }
  }
  return null;
}

/**
 * 从 npm/winget 生成的 .cmd / .bat shim 中解析其真正调用的 `cli.js` 绝对路径。
 *
 * 典型 shim：
 *
 *   "%_prog%"  "%dp0%\node_modules\@anthropic-ai\claude-code\cli.js" %*
 *
 * 思路：读取 shim 文本，找第一个 `<dp0>...\xxx.js`（或绝对 .js 路径），
 * 把 `%dp0%` / `"%dp0%\` 替换成 shim 自身所在目录。匹配不到返回 null。
 */
export function resolveCliJsFromShim(shimPath: string): string | null {
  try {
    const body = fs.readFileSync(shimPath, 'utf-8');
    const dp0 = path.dirname(shimPath);
    // 优先匹配 "%dp0%\..."
    const m1 = body.match(/"%dp0%\\([^"]+\.js)"/i);
    if (m1) {
      const rel = m1[1] as string;
      const abs = path.join(dp0, rel);
      if (fs.existsSync(abs)) return abs;
    }
    // 其次匹配未带引号的绝对 .js 路径
    const m2 = body.match(/([A-Za-z]:\\[^\s"]+?\.js)/);
    if (m2) {
      const abs = m2[1] as string;
      if (fs.existsSync(abs)) return abs;
    }
    return null;
  } catch {
    return null;
  }
}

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

/**
 * 从事件中提取文本增量。兼容 Claude Code CLI 的 stream-json 格式：
 *
 *   1. result 事件：`{"type":"result","result":"<final text>"}` —— 最终汇总
 *   2. assistant 事件：`{"type":"assistant","message":{"content":[{"type":"text","text":"..."}, ...]}}`
 *   3. stream_event 包装：`{"type":"stream_event","event":{"type":"content_block_delta","delta":{"text":"..."}}}`
 *   4. 早期 / 直接形态：`{"type":"text","text":"..."}` 或 `{"delta":{"text":"..."}}`
 */
export function extractText(ev: ClaudeStreamEvent): string {
  // 1. result 事件携带完整最终输出
  if (ev.type === 'result' && typeof ev.result === 'string') {
    return ev.result;
  }

  // 2. assistant 事件（claude code CLI 在每个 turn 末尾发一次）
  if (ev.type === 'assistant') {
    const msg = ev.message;
    if (msg !== null && typeof msg === 'object') {
      const content = (msg as Record<string, unknown>).content;
      if (Array.isArray(content)) {
        const parts: string[] = [];
        for (const block of content) {
          if (block !== null && typeof block === 'object') {
            const b = block as Record<string, unknown>;
            if (b.type === 'text' && typeof b.text === 'string') {
              parts.push(b.text);
            }
          }
        }
        if (parts.length > 0) return parts.join('');
      }
    }
    return '';
  }

  // 3. stream_event 包装：递归取内层 event.delta.text
  if (ev.type === 'stream_event') {
    const inner = ev.event;
    if (inner !== null && typeof inner === 'object') {
      return extractText(inner as ClaudeStreamEvent);
    }
    return '';
  }

  // 4. 直接形态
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

    // claude CLI 的 stream-json 输出强制要求 --verbose；否则 stream 在结束前
    // 不会逐行 flush，外层流式解析得到 0 行。
    const args = [
      '-p',
      opts.query,
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      ...(opts.extraArgs ?? []),
    ];

    const start = Date.now();
    // Windows 上 `claude` 通常是 `claude.cmd` shim；Node spawn 在不开 shell 时
    // 不会自动解析 .cmd/.bat/.exe 后缀。开 shell 又会把数组参数二次分词，
    // 而 cmd /c "<line>" 还会在 query 中的 LF 字符处截断命令——这正是
    // 含多行 query 时子进程"静默无输出"的根因。
    //
    // 解决：直接定位 .cmd shim 内部的 cli.js，改用 `node <cli.js> ...` 启动；
    // spawn 不开 shell，参数数组原样透传，多行 query 不再被破坏。
    const resolved = resolveBin(bin) ?? bin;
    let actualBin = resolved;
    let actualArgs = args;
    let useShell = false;
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
      const cliJs = resolveCliJsFromShim(resolved);
      if (cliJs !== null) {
        // 不走 shell：用 node 直接启动 cli.js，避免 cmd 解析 query 中 LF。
        actualBin = process.execPath; // 当前 node 二进制
        actualArgs = [cliJs, ...args];
        useShell = false;
      } else {
        // 兜底：仍走 shell，但 query 单独 quote。多行 query 在此路径下仍可能丢。
        const escaped = args
          .map((a) => (a.includes(' ') || a.includes('"') ? `"${a.replace(/"/g, '\\"')}"` : a))
          .join(' ');
        actualBin = `"${resolved}" ${escaped}`;
        actualArgs = [];
        useShell = true;
      }
    }

    const child: ChildProcess = spawn(actualBin, actualArgs, {
      cwd: opts.projectRoot,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: useShell,
      windowsVerbatimArguments: useShell,
    });

    let timedOut = false;
    let spawnError: string | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);

    const events: ClaudeStreamEvent[] = [];
    /** 增量文本（来自 stream_event.event.delta.text），用于实时进度。 */
    const deltaParts: string[] = [];
    /** 最终汇总文本（来自 result 事件），优先级最高。 */
    let resultText: string | null = null;
    /** assistant 完整消息文本（result 缺失时兜底）。 */
    const assistantParts: string[] = [];

    let triggered = false;
    let buffer = '';
    let stderrBuf = '';

    const onLine = (line: string): void => {
      const ev = parseStreamLine(line);
      if (ev === null) return;
      if (events.length < MAX_EVENTS_CAP) events.push(ev);

      // 优先 result（最终汇总）
      if (ev.type === 'result' && typeof ev.result === 'string') {
        resultText = ev.result;
      } else if (ev.type === 'assistant') {
        const t = extractText(ev);
        if (t.length > 0) assistantParts.push(t);
      } else if (ev.type === 'stream_event') {
        const t = extractText(ev);
        if (t.length > 0) deltaParts.push(t);
      } else {
        const t = extractText(ev);
        if (t.length > 0) deltaParts.push(t);
      }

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

    child.stderr?.on('data', (chunk: Buffer | string) => {
      // 只保留前 4KB stderr，防止恶意/异常输出爆内存。
      if (stderrBuf.length < 4096) {
        stderrBuf += chunk.toString('utf-8');
      }
    });

    // spawn 失败（ENOENT 等）走 'error' 事件，不会触发 'close' 时带退出码。
    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnError = `spawn_error ${err.code ?? ''}: ${err.message}`;
    });

    const exitCode: number | null = await new Promise((resolve) => {
      child.on('close', (code) => resolve(code));
      child.on('error', () => resolve(null));
    });

    clearTimeout(timer);
    if (buffer.length > 0) onLine(buffer);
    cleanupCmd?.();

    // 文本优先级：result（最终）→ assistant（兜底）→ deltas（更早期形态）
    let text: string;
    if (resultText !== null) {
      text = resultText;
    } else if (assistantParts.length > 0) {
      text = assistantParts.join('');
    } else {
      text = deltaParts.join('');
    }

    return {
      triggered,
      events,
      text,
      exitCode,
      wallClockSeconds: (Date.now() - start) / 1000,
      timedOut,
      ...(spawnError !== null ? { spawnError } : {}),
      ...(stderrBuf.length > 0 ? { stderr: stderrBuf } : {}),
    };
  }
}
