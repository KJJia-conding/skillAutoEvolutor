import { describe, expect, it } from 'vitest';
import { VERSION } from '../../src/index.js';

describe('smoke', () => {
  it('toolchain works', () => {
    expect(1 + 1).toBe(2);
  });

  it('exports a VERSION string', () => {
    expect(typeof VERSION).toBe('string');
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});
