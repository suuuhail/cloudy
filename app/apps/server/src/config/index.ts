/**
 * Config loader: reads `.env` from the repository root (real environment variables win), validates
 * it with the zod schema and fails fast with every problem listed (first-run.md §4).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { configSchema, type EnvConfig } from './schema';
import { REPO_ROOT, resolveFromRoot } from './paths';

export { CONFIG_VARS, LOG_LEVELS, configSchema, renderEnvExample, type EnvConfig, type LogLevel } from './schema';
export { REPO_ROOT, WEB_DIST_DIR, MIGRATIONS_DIR, resolveFromRoot } from './paths';

export interface Config extends EnvConfig {
  /** Absolute DATA_DIR. */
  readonly dataDir: string;
  /** Absolute `DATA_DIR/media`. */
  readonly mediaDir: string;
  /** `new URL(APP_URL).origin`, used by the Origin check. */
  readonly appOrigin: string;
  /** ffmpeg / ffprobe command (FFMPEG_PATH / FFPROBE_PATH, else the bare name, found on PATH). */
  readonly ffmpegPath: string;
  readonly ffprobePath: string;
}

export interface ConfigIssue {
  path: string;
  message: string;
}

export class ConfigError extends Error {
  readonly issues: ConfigIssue[];
  constructor(issues: ConfigIssue[]) {
    super(
      ['Invalid configuration (check .env; run `npm run setup` to create it):', ...issues.map((i) => `  - ${i.path}: ${i.message}`)].join(
        '\n',
      ),
    );
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** Reads `<repo>/.env` (if present) and overlays the real environment. */
export function readEnvSources(envFile = join(REPO_ROOT, '.env'), env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const fromFile: Record<string, string | undefined> = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {};
  return { ...fromFile, ...env };
}

/** Validates a raw env record. Throws ConfigError listing every problem. */
export function parseConfig(raw: Record<string, string | undefined>): Config {
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((i) => ({
        path: i.path.length ? i.path.join('.') : '(root)',
        message: i.message === 'Invalid input: expected string, received undefined' ? 'required' : i.message,
      })),
    );
  }
  const c = result.data;
  const dataDir = resolveFromRoot(c.DATA_DIR);
  return Object.freeze({
    ...c,
    dataDir,
    mediaDir: join(dataDir, 'media'),
    appOrigin: new URL(c.APP_URL).origin,
    ffmpegPath: c.FFMPEG_PATH ?? 'ffmpeg',
    ffprobePath: c.FFPROBE_PATH ?? 'ffprobe',
  });
}

let cached: Config | undefined;

/** Loads (once) and returns the process configuration. */
export function loadConfig(): Config {
  cached ??= parseConfig(readEnvSources());
  return cached;
}

/** Loads config or prints every problem and exits with code 1 (for CLIs and main). */
export function loadConfigOrExit(): Config {
  try {
    return loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}
