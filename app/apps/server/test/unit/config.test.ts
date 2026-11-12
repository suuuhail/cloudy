import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONFIG_VARS, ConfigError, configSchema, parseConfig, renderEnvExample, REPO_ROOT } from '../../src/config/index';

const secrets = () => ({ CLOUDCLIPP_KEK: randomBytes(32).toString('base64'), AUTH_SECRET: randomBytes(48).toString('base64url') });

describe('config', () => {
  it('applies the first-run.md §4 defaults', () => {
    const c = parseConfig(secrets());
    expect(c.PORT).toBe(8787);
    expect(c.MEDIA_PORT).toBe(8788);
    expect(c.APP_URL).toBe('http://localhost:5173');
    expect(c.appOrigin).toBe('http://localhost:5173');
    expect(c.DATABASE_URL).toBe('postgres://cloudclipp_owner:cloudclipp@127.0.0.1:54329/cloudclipp');
    expect(c.APP_DATABASE_URL).toContain('cloudclipp_app');
    expect(c.WORKER_DATABASE_URL).toContain('cloudclipp_worker');
    expect(c.INSTAGRAM_GRAPH_VERSION).toBe('v25.0');
    expect(c.ENABLE_SANDBOX).toBe(true);
    expect(c.LOG_LEVEL).toBe('info');
    expect(c.MEDIA_PUBLIC_URL).toBeUndefined();
    expect(c.dataDir).toBe(join(REPO_ROOT, '.data'));
    expect(c.mediaDir).toBe(join(REPO_ROOT, '.data', 'media'));
    expect(c.ffmpegPath).toBe('ffmpeg');
  });

  it('lists every problem at once', () => {
    try {
      parseConfig({ PORT: 'abc', MEDIA_PUBLIC_URL: 'http://not-https.example', CLOUDCLIPP_KEK: 'short', LOG_LEVEL: 'loud' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const paths = (err as ConfigError).issues.map((i) => i.path);
      expect(paths).toEqual(expect.arrayContaining(['PORT', 'MEDIA_PUBLIC_URL', 'CLOUDCLIPP_KEK', 'AUTH_SECRET', 'LOG_LEVEL']));
      expect((err as ConfigError).message).toContain('npm run setup');
    }
  });

  it('parses booleans, trims the media URL and refuses equal ports', () => {
    const c = parseConfig({ ...secrets(), ENABLE_SANDBOX: 'false', MEDIA_PUBLIC_URL: 'https://x.trycloudflare.com/' });
    expect(c.ENABLE_SANDBOX).toBe(false);
    expect(c.MEDIA_PUBLIC_URL).toBe('https://x.trycloudflare.com');
    expect(() => parseConfig({ ...secrets(), PORT: '9000', MEDIA_PORT: '9000' })).toThrow(/MEDIA_PORT/);
  });

  it('documents every schema variable, and .env.example is generated from the schema', () => {
    const schemaKeys = Object.keys(configSchema.def.shape ?? {}).sort();
    expect(CONFIG_VARS.map((v) => v.name).sort()).toEqual(schemaKeys);
    const example = readFileSync(join(REPO_ROOT, '.env.example'), 'utf8').replace(/\r\n/g, '\n');
    expect(example).toBe(renderEnvExample());
  });
});
