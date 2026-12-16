import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { partitionPackageTests, sourceNeedsIsolation } from './vitest-isolation.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('vitest isolation partition', () => {
  it('treats module mocks and environment writes as isolated', () => {
    expect(sourceNeedsIsolation('vi.mock(() => {})')).toBe(true);
    expect(sourceNeedsIsolation('vi.doMock(() => {})')).toBe(true);
    expect(sourceNeedsIsolation('vi.stubEnv("A", "b")')).toBe(true);
    expect(sourceNeedsIsolation('vi.stubGlobal("fetch", fetch)')).toBe(true);
    expect(sourceNeedsIsolation('process.env.FOO = "a"')).toBe(true);
    expect(sourceNeedsIsolation('process.env[KEY] = "a"')).toBe(true);
    expect(sourceNeedsIsolation('delete process.env.FOO')).toBe(true);
    expect(sourceNeedsIsolation('delete process.env[KEY]')).toBe(true);
  });

  it('leaves environment reads and ordinary tests shared', () => {
    expect(sourceNeedsIsolation('const value = process.env.FOO')).toBe(false);
    expect(sourceNeedsIsolation('const value = process.env[KEY]')).toBe(false);
    expect(sourceNeedsIsolation('vi.mocked(logAuditEntry)')).toBe(false);
    expect(sourceNeedsIsolation('expect(1).toBe(1)')).toBe(false);
  });

  it('splits package tests into disjoint sets that match the source scan', () => {
    const { isolated, shared } = partitionPackageTests(repoRoot);
    const sharedSet = new Set(shared);

    expect(isolated.length).toBeGreaterThan(0);
    expect(shared.length).toBeGreaterThan(isolated.length);
    expect(isolated.filter((file) => sharedSet.has(file))).toEqual([]);
    expect(isolated).toContain('packages/cli/src/utils/file-input.test.ts');
    expect(shared).toContain('packages/common/src/argument-validation.test.ts');

    for (const file of isolated) {
      expect(sourceNeedsIsolation(fs.readFileSync(path.join(repoRoot, file), 'utf8')), file).toBe(
        true,
      );
    }
    for (const file of shared) {
      expect(sourceNeedsIsolation(fs.readFileSync(path.join(repoRoot, file), 'utf8')), file).toBe(
        false,
      );
    }
  });
});
