/**
 * Change Poller — HTTP 轮询外部 CR API + 写回状态。
 *
 * 设计：
 *   - GET base_url + poll_path → 一次仅取 1 条 pending CR（其余下次再拉）
 *   - PATCH base_url + update_path（替换 {id}）→ 写回处理结果，失败仅 warn
 *   - base_url 为空时 poll() 直接返回 null（CLI 模式无需依赖 API）
 */
import { ChangeRequestSchema, type ChangeRequest } from '../types/change-request.js';
import type { CRStatus } from '../types/change-request.js';
import type { Config } from '../core/config.js';
import type { AppLogger } from '../core/logger.js';

export interface ChangePoller {
  poll(): Promise<ChangeRequest | null>;
  writeBack(crId: string, status: CRStatus): Promise<void>;
}

/** 默认 fetch 实现；测试可注入 customFetch 覆盖。 */
type FetchLike = (
  url: string,
  init?: { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

export class HttpChangePoller implements ChangePoller {
  constructor(
    private readonly config: Config,
    private readonly logger: AppLogger,
    private readonly fetcher: FetchLike = (globalThis.fetch as unknown) as FetchLike,
  ) {}

  async poll(): Promise<ChangeRequest | null> {
    const base = this.config.api.base_url;
    if (base.length === 0) return null;
    const url = base.replace(/\/$/, '') + this.config.api.poll_path;
    try {
      const r = await this.withTimeout(
        this.fetcher(url, { method: 'GET' }),
      );
      if (!r.ok) {
        this.logger.warn(
          { status: r.status, url },
          'change_poller_non_ok_status',
        );
        return null;
      }
      const data = await r.json();
      // 接受单对象或非空数组取首条
      let cr: unknown;
      if (Array.isArray(data)) {
        if (data.length === 0) return null;
        cr = data[0];
      } else {
        cr = data;
      }
      if (cr === null || cr === undefined) return null;
      return ChangeRequestSchema.parse(cr);
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'change_poller_fetch_failed',
      );
      return null;
    }
  }

  async writeBack(crId: string, status: CRStatus): Promise<void> {
    const base = this.config.api.base_url;
    if (base.length === 0) return;
    const url =
      base.replace(/\/$/, '') +
      this.config.api.update_path.replace('{id}', encodeURIComponent(crId));
    try {
      const r = await this.withTimeout(
        this.fetcher(url, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status }),
        }),
      );
      if (!r.ok) {
        this.logger.warn(
          { status: r.status, url, crId },
          'change_poller_writeback_failed',
        );
      }
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err), crId },
        'change_poller_writeback_failed',
      );
    }
  }

  private async withTimeout<T>(p: Promise<T>): Promise<T> {
    const ms = this.config.api.timeout_seconds * 1000;
    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error('change_poller_timeout')), ms);
    });
    try {
      return await Promise.race([p, timeout]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
}

/** 占位 poller：CLI 模式不需要外部 API 时使用。 */
export class NoopChangePoller implements ChangePoller {
  async poll(): Promise<ChangeRequest | null> {
    return null;
  }
  async writeBack(): Promise<void> {
    // no-op
  }
}
