import fs from 'node:fs';
import path from 'node:path';

const TEST_FILE = /\.(?:test|spec)\.ts$/;

// vi.mock and env writes stick to the worker module cache when isolation is off.
const ISOLATION_PATTERNS = [
  /\bvi\.doMock\s*\(/,
  /\bvi\.mock\s*\(/,
  /\bvi\.stubEnv\s*\(/,
  /\bvi\.stubGlobal\s*\(/,
  /(?<![\w.])process\.env(?:\.[A-Za-z0-9_]+|\[[^\]]+\])\s*=/,
  /\bdelete\s+process\.env\b/,
];

/**
 * @param {string} source
 * @returns {boolean}
 */
export function sourceNeedsIsolation(source) {
  return ISOLATION_PATTERNS.some((pattern) => pattern.test(source));
}

/**
 * @param {string} directory
 * @param {string[]} files
 */
function collectPackageTests(directory, files) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      collectPackageTests(fullPath, files);
      continue;
    }
    if (TEST_FILE.test(entry.name) && fullPath.includes(`${path.sep}src${path.sep}`)) {
      files.push(fullPath);
    }
  }
}

/**
 * @param {string} repoRoot
 * @returns {{ isolated: string[], shared: string[] }}
 */
export function partitionPackageTests(repoRoot) {
  const files = [];
  collectPackageTests(path.join(repoRoot, 'packages'), files);
  const isolated = [];
  const shared = [];
  for (const fullPath of files) {
    const relativePath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
    const source = fs.readFileSync(fullPath, 'utf8');
    if (sourceNeedsIsolation(source)) {
      isolated.push(relativePath);
    } else {
      shared.push(relativePath);
    }
  }
  isolated.sort();
  shared.sort();
  return { isolated, shared };
}
