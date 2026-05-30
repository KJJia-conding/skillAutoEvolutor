/**
 * Logger — pino JSON Lines 结构化日志。
 *
 * 设计：
 *   - 顶层 logger 由 createLogger(config) 构造，输出到 stdout
 *   - 子 logger 用 logger.child({ phase, runId, crId }) 注入上下文
 *   - 每条日志最少含：timestamp / level / phase（若注入）/ runId / msg
 *   - durationMs 在调用点显式带入：logger.info({ durationMs: 12 }, 'phase done')
 *
 * 注：vitest 测试中复用 pino().child(...)；为避免 ESM/CJS pino 包装在
 * 不同 Node 版本下输出形态差异，我们在测试里通过 destination stream
 * 接管 stdout（见 tests/unit/logger.test.ts）。
 */
import pino, { type Logger, type LoggerOptions, type DestinationStream } from 'pino';
import type { Config } from './config.js';

export type AppLogger = Logger;

/**
 * 创建顶层 logger。
 *
 * @param config 仅用 config.logging.level
 * @param destination 可选目的流（测试时传入捕获 stream）
 */
export function createLogger(
  config: Pick<Config, 'logging'>,
  destination?: DestinationStream,
): AppLogger {
  const opts: LoggerOptions = {
    level: config.logging.level,
    base: undefined, // 不附加 pid / hostname；保持每行尽量瘦
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
    },
  };
  return destination !== undefined ? pino(opts, destination) : pino(opts);
}

/**
 * 派生带阶段上下文的子 logger。包装一层是为了语义清晰；
 * 直接调用 parent.child(...) 也合法。
 */
export function withPhase(
  parent: AppLogger,
  ctx: { phase?: string; runId?: string; crId?: string; [k: string]: unknown },
): AppLogger {
  return parent.child(ctx);
}
