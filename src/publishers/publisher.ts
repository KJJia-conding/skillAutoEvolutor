/**
 * Publisher — 发布插件接口。
 *
 * 默认实现 NoopPublisher 仅 log；git_publisher / webhook 后续作为可选插件实现，
 * 不入主管线默认依赖。
 */
import type { Skill } from '../types/skill.js';
import type { EvalResult } from '../types/version.js';
import type { Config } from '../core/config.js';

export interface PublishInput {
  skill: Skill;
  evalResult: EvalResult;
  runId: string;
  config: Config;
}

export interface Publisher {
  publish(input: PublishInput): Promise<void>;
}

export class NoopPublisher implements Publisher {
  async publish(input: PublishInput): Promise<void> {
    // 仅 console；正式 logger 由调用方注入到 wrapper（或直接换实现）。
    // 不抛错——publish 失败应靠 throw 上抛。
    void input;
  }
}
