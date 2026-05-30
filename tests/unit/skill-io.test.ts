import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  listHeadings,
  loadSkill,
  parseSkillMd,
  saveSkill,
  validateStructure,
} from '../../src/core/skill-io.js';
import type { Skill } from '../../src/types/skill.js';

const FIXTURE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'sample-skill',
);

// ---------- parseSkillMd / listHeadings ----------

describe('skill-io — parseSkillMd', () => {
  it('parses frontmatter + body + headings', () => {
    const text = [
      '---',
      'name: x',
      'description: hi',
      '---',
      '',
      '# H1',
      'text',
      '## H2',
    ].join('\n');
    const r = parseSkillMd(text);
    expect(r.frontmatter).toEqual({ name: 'x', description: 'hi' });
    expect(r.body).toContain('# H1');
    expect(r.headings).toEqual(['# H1', '## H2']);
  });

  it('throws when frontmatter is missing', () => {
    expect(() => parseSkillMd('# just a body\n')).toThrowError(
      /missing YAML frontmatter/,
    );
  });

  it('throws when frontmatter is not a mapping', () => {
    expect(() => parseSkillMd('---\n- a\n- b\n---\nbody')).toThrowError(
      /YAML mapping/,
    );
  });

  it('listHeadings ignores hash inside body text', () => {
    const body = [
      'plain line',
      '#NotAHeading because no space',
      '# Real heading',
      'a # mid-line hash',
      '### Third level',
    ].join('\n');
    expect(listHeadings(body)).toEqual(['# Real heading', '### Third level']);
  });
});

// ---------- loadSkill / saveSkill ----------

describe('skill-io — loadSkill', () => {
  it('loads fixture skill', () => {
    const s = loadSkill(FIXTURE_DIR);
    expect(s.name).toBe('sample-skill');
    expect(s.description).toMatch(/minimal skill/);
    expect(s.body).toContain('## Usage');
    expect(s.scripts).toHaveProperty('foo.ts');
    expect(s.scripts['foo.ts']).toContain('FIXTURE_CONST');
    expect(s.references).toHaveProperty('guide.md');
    expect(s.sourceDir).toBe(FIXTURE_DIR);
  });

  it('throws when SKILL.md is absent', () => {
    expect(() => loadSkill(path.join(FIXTURE_DIR, '_does_not_exist_'))).toThrow(
      /SKILL\.md not found/,
    );
  });

  it('throws when frontmatter has no name', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-io-bad-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'SKILL.md'),
        '---\ndescription: nameless\n---\nbody\n',
        'utf-8',
      );
      expect(() => loadSkill(dir)).toThrowError(/non-empty `name`/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('skill-io — saveSkill round-trip', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-io-rt-'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('save then load preserves all fields', () => {
    const s = loadSkill(FIXTURE_DIR);
    const target = path.join(tmp, 'copy');
    saveSkill({ ...s, sourceDir: target }, target);
    const reloaded = loadSkill(target);
    expect(reloaded.name).toBe(s.name);
    expect(reloaded.description).toBe(s.description);
    expect(reloaded.body.trim()).toBe(s.body.trim());
    expect(reloaded.scripts).toEqual(s.scripts);
    expect(reloaded.references).toEqual(s.references);
  });

  it('saveSkill creates directory if missing', () => {
    const target = path.join(tmp, 'nested', 'newskill');
    expect(fs.existsSync(target)).toBe(false);
    saveSkill(
      {
        name: 'x',
        description: 'd',
        body: '# H\n',
        scripts: {},
        references: {},
        sourceDir: target,
      },
      target,
    );
    expect(fs.existsSync(path.join(target, 'SKILL.md'))).toBe(true);
  });
});

// ---------- validateStructure ----------

describe('skill-io — validateStructure', () => {
  function mkSkill(body: string): Skill {
    return {
      name: 'x',
      description: 'd',
      body,
      scripts: {},
      references: {},
      sourceDir: '/x',
    };
  }

  it('passes when only adding new headings', () => {
    const oldS = mkSkill('# A\n\n## B\n');
    const newS = mkSkill('# A\n\n## B\n\n## C\n');
    expect(validateStructure(oldS, newS)).toEqual([]);
  });

  it('flags heading count decrease', () => {
    const oldS = mkSkill('# A\n\n## B\n\n## C\n');
    const newS = mkSkill('# A\n\n## B\n');
    const v = validateStructure(oldS, newS);
    expect(v.length).toBeGreaterThanOrEqual(1);
    expect(v.some((x) => x.checkId === 'structure-heading-count')).toBe(true);
  });

  it('flags missing original section', () => {
    const oldS = mkSkill('# A\n\n## B\n\n## C\n');
    const newS = mkSkill('# A\n\n## B\n\n## D\n'); // C lost, D added → count same
    const v = validateStructure(oldS, newS);
    expect(v.some((x) => x.checkId === 'structure-section-loss')).toBe(true);
  });

  it('passes identical bodies', () => {
    const s = mkSkill('# A\n\n## B\n');
    expect(validateStructure(s, s)).toEqual([]);
  });

  it('flags both rules when both broken', () => {
    const oldS = mkSkill('# A\n\n## B\n\n## C\n');
    const newS = mkSkill('# X\n');
    const v = validateStructure(oldS, newS);
    const ids = v.map((x) => x.checkId);
    expect(ids).toContain('structure-heading-count');
    expect(ids).toContain('structure-section-loss');
  });
});
