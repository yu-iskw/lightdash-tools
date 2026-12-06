/**
 * Read a process env value, treating empty string as unset.
 */

/** Parses a boolean env value (`1`/`true`/`yes`, `0`/`false`/`no`); unset → `defaultValue`. */
export function parseBooleanEnv(
  name: string,
  value: string | undefined,
  defaultValue: boolean,
): boolean {
  if (value === undefined) return defaultValue;
  if (value === '1' || value === 'true' || value === 'yes') return true;
  if (value === '0' || value === 'false' || value === 'no') return false;
  throw new Error(`Invalid ${name}: ${value}. Expected 1, true, yes, 0, false, or no.`);
}

export function readEnv(name: string, env: NodeJS.ProcessEnv): string | undefined {
  // eslint-disable-next-line security/detect-object-injection -- env var names are fixed constants at call sites
  const value = env[name];
  if (value === undefined || value === '') return undefined;
  return value;
}
