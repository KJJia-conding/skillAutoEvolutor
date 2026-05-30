import { describe, expect, it } from 'vitest';
import {
  extractText,
  isSkillTrigger,
  parseStreamLine,
  writeTempCommandFile,
} from '../../src/core/claude-cli.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

describe('claude-cli — parseStreamLine', () => {
  it('parses valid JSON line', () => {
    expect(parseStreamLine('{"type":"text","text":"hi"}')).toEqual({
      type: 'text',
      text: 'hi',
    });
  });

  it('returns null on empty / whitespace', () => {
    expect(parseStreamLine('')).toBeNull();
    expect(parseStreamLine('   \n')).toBeNull();
  });

  it('returns null on invalid JSON', () => {
    expect(parseStreamLine('{ broken')).toBeNull();
  });

  it('returns null on non-object root (array / scalar)', () => {
    expect(parseStreamLine('[1,2,3]')).toBeNull();
    expect(parseStreamLine('42')).toBeNull();
    expect(parseStreamLine('"str"')).toBeNull();
  });
});

describe('claude-cli — isSkillTrigger', () => {
  it('matches direct tool_use Skill event with command in input', () => {
    const ev = {
      type: 'tool_use',
      name: 'Skill',
      input: { command: '/sample-skill-abc12345' },
    };
    expect(isSkillTrigger(ev, 'sample-skill-abc12345')).toBe(true);
  });

  it('matches via content_block_start wrapper', () => {
    const ev = {
      type: 'content_block_start',
      content_block: {
        type: 'tool_use',
        name: 'Skill',
        input: { description: 'using sample-skill-abc12345' },
      },
    };
    expect(isSkillTrigger(ev, 'sample-skill-abc12345')).toBe(true);
  });

  it('does not match a different tool', () => {
    const ev = {
      type: 'tool_use',
      name: 'Read',
      input: { path: '/some/file' },
    };
    expect(isSkillTrigger(ev, 'sample-skill-abc12345')).toBe(false);
  });

  it('does not match Skill tool with different command name', () => {
    const ev = {
      type: 'tool_use',
      name: 'Skill',
      input: { command: '/other-skill-xxx' },
    };
    expect(isSkillTrigger(ev, 'sample-skill-abc12345')).toBe(false);
  });

  it('input as string also works', () => {
    const ev = {
      type: 'tool_use',
      name: 'Skill',
      input: 'invoking /sample-skill-abc12345 now',
    };
    expect(isSkillTrigger(ev, 'sample-skill-abc12345')).toBe(true);
  });
});

describe('claude-cli — extractText', () => {
  it('extracts from { type: text, text }', () => {
    expect(extractText({ type: 'text', text: 'hello' })).toBe('hello');
  });

  it('extracts from delta payload', () => {
    expect(
      extractText({ type: 'content_block_delta', delta: { text: 'world' } }),
    ).toBe('world');
  });

  it('returns empty when no text', () => {
    expect(extractText({ type: 'tool_use' })).toBe('');
  });
});

describe('claude-cli — writeTempCommandFile', () => {
  it('creates temp command file referring to skill, cleanup deletes it', () => {
    const skillRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-evol-cmd-'));
    const projectRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'skill-evol-prj-'),
    );
    try {
      const skillDir = path.join(skillRoot, 'my-skill');
      fs.mkdirSync(skillDir);
      fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        '---\nname: my-skill\n---\nbody\n',
        'utf-8',
      );

      const r = writeTempCommandFile({ projectRoot, skillDir });
      expect(r.commandName).toMatch(/^my-skill-[0-9a-f]{8}$/);
      expect(fs.existsSync(r.commandFile)).toBe(true);
      const content = fs.readFileSync(r.commandFile, 'utf-8');
      expect(content).toContain('temp command for skill my-skill');
      expect(content).toContain('name: my-skill');

      r.cleanup();
      expect(fs.existsSync(r.commandFile)).toBe(false);

      // 二次 cleanup 不抛
      r.cleanup();
    } finally {
      fs.rmSync(skillRoot, { recursive: true, force: true });
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('throws when SKILL.md is absent', () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-evol-prj-'));
    const skillDir = path.join(projectRoot, 'no-such-skill');
    try {
      expect(() => writeTempCommandFile({ projectRoot, skillDir })).toThrow(
        /SKILL\.md not found/,
      );
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
