import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loginRights, maskGrant, RUNTIME_PRIVILEGES } from '../../src/cli/doctor';
import { CONFIG_VARS, ConfigError, configSchema, DEV_DATABASE_URL, MIGRATIONS_DIR, parseConfig, renderEnvExample, REPO_ROOT } from '../../src/config/index';
import { databaseUrlProblem, parseDatabaseUrl, redactDatabaseUrl } from '../../src/db/pool';

const secrets = () => ({ CLOUDCLIPP_KEK: randomBytes(32).toString('base64'), AUTH_SECRET: randomBytes(48).toString('base64url') });

/** The DATABASE_URL problem reported for a value, or null when it is accepted. */
function databaseUrlIssue(value: string): string | null {
  try {
    parseConfig({ ...secrets(), DATABASE_URL: value });
    return null;
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    const issue = (err as ConfigError).issues.find((i) => i.path === 'DATABASE_URL');
    expect(issue, `expected DATABASE_URL to be the problem for ${value}`).toBeDefined();
    // The message must never repeat the value: it holds the password.
    expect((err as ConfigError).message).not.toContain(value);
    return issue?.message ?? '';
  }
}

describe('config', () => {
  it('applies the defaults', () => {
    const c = parseConfig(secrets());
    expect(c.PORT).toBe(8787);
    expect(c.MEDIA_PORT).toBe(8788);
    expect(c.APP_URL).toBe('http://localhost:5173');
    expect(c.appOrigin).toBe('http://localhost:5173');
    // One database URL: the dev MariaDB of `npm run db:start`.
    expect(c.DATABASE_URL).toBe('mysql://root:cloudy-dev-only@127.0.0.1:33306/cloudy');
    expect(c.DATABASE_URL).toBe(DEV_DATABASE_URL);
    // The second login is optional: without it the running app uses DATABASE_URL.
    expect(c.APP_DATABASE_URL).toBeUndefined();
    expect(c.runtimeDatabaseUrl).toBe(DEV_DATABASE_URL);
    expect(c).not.toHaveProperty('WORKER_DATABASE_URL');
    expect(c.INSTAGRAM_GRAPH_VERSION).toBe('v27.0');
    expect(c.ENABLE_SANDBOX).toBe(true);
    expect(c.LOG_LEVEL).toBe('info');
    expect(c.MEDIA_PUBLIC_URL).toBeUndefined();
    expect(c.dataDir).toBe(join(REPO_ROOT, '.data'));
    expect(c.mediaDir).toBe(join(REPO_ROOT, '.data', 'media'));
    expect(c.ffmpegPath).toBe('ffmpeg');
  });

  it('accepts a mysql:// or mariadb:// URL and nothing else as DATABASE_URL', () => {
    expect(databaseUrlIssue('mysql://u123_cloudy:pw@127.0.0.1:3306/u123_cloudy')).toBeNull();
    expect(databaseUrlIssue('mariadb://user:p%40ss%23word@db.example.com/cloudy')).toBeNull();
    expect(databaseUrlIssue('mysql://user@127.0.0.1/cloudy')).toBeNull();

    // The Postgres URL of the old setup: refused, with a message that shows the shape wanted.
    expect(databaseUrlIssue('postgres://cloudclipp_owner:cloudclipp@127.0.0.1:54329/cloudclipp')).toMatch(/mysql:\/\/USER:PASSWORD@127\.0\.0\.1:3306\/DATABASE/);
    // mysql2 would read ?options as driver settings (multipleStatements among them).
    expect(databaseUrlIssue('mysql://user:pw@127.0.0.1:3306/cloudy?multipleStatements=true')).toMatch(/no \?options/);
    expect(databaseUrlIssue('mysql://user:pw@127.0.0.1:3306/cloudy?ssl=1')).not.toBeNull();
    // A password with an unencoded # cuts the URL short; one with an unencoded @ moves the host.
    expect(databaseUrlIssue('mysql://user:pa#ss@127.0.0.1:3306/cloudy')).toMatch(/percent-encode/);
    expect(databaseUrlIssue('mysql://user:pass@127.0.0.1:3306/cloudy#frag')).not.toBeNull();
    expect(databaseUrlIssue('mysql://127.0.0.1:3306/cloudy')).not.toBeNull(); // no user
    expect(databaseUrlIssue('mysql://user:pw@127.0.0.1:3306')).not.toBeNull(); // no database
    expect(databaseUrlIssue('mysql://user:pw@127.0.0.1:3306/')).not.toBeNull();
    expect(databaseUrlIssue('mysql://user:pw@127.0.0.1:3306/a/b')).not.toBeNull();
    expect(databaseUrlIssue('mysql://user:pw@127.0.0.1:3306/cloudy; drop')).not.toBeNull();
    expect(databaseUrlIssue('mysql://user:pw@:3306/cloudy')).not.toBeNull(); // no host
    expect(databaseUrlIssue('not a url')).not.toBeNull();

    // The third URL of the Postgres setup is simply ignored when an old .env still has it.
    const c = parseConfig({ ...secrets(), WORKER_DATABASE_URL: 'postgres://x:y@127.0.0.1/z' });
    expect(c.DATABASE_URL).toBe(DEV_DATABASE_URL);
    expect(c).not.toHaveProperty('WORKER_DATABASE_URL');
  });

  it('takes an optional second login for the running app, and runs on DATABASE_URL without it', () => {
    const owner = 'mysql://u123_owner:owner-pw@127.0.0.1:3306/u123_cloudy';
    const app = 'mysql://u123_app:app-pw@127.0.0.1:3306/u123_cloudy';

    // One login (the default): everything uses DATABASE_URL. An empty value means "not set".
    for (const raw of [{}, { APP_DATABASE_URL: '' }, { APP_DATABASE_URL: '   ' }]) {
      const one = parseConfig({ ...secrets(), DATABASE_URL: owner, ...raw });
      expect(one.APP_DATABASE_URL).toBeUndefined();
      expect(one.runtimeDatabaseUrl).toBe(owner);
    }

    // Two logins: the app runs on the restricted one; DATABASE_URL stays the owning login.
    const two = parseConfig({ ...secrets(), DATABASE_URL: owner, APP_DATABASE_URL: app });
    expect(two.DATABASE_URL).toBe(owner);
    expect(two.APP_DATABASE_URL).toBe(app);
    expect(two.runtimeDatabaseUrl).toBe(app);

    // The same shape rules as DATABASE_URL, and the message never repeats the value.
    const problem = (value: string): string => {
      try {
        parseConfig({ ...secrets(), DATABASE_URL: owner, APP_DATABASE_URL: value });
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        expect((err as ConfigError).message).not.toContain(value);
        expect((err as ConfigError).message).not.toContain('app-pw');
        return (err as ConfigError).issues.find((i) => i.path === 'APP_DATABASE_URL')?.message ?? '';
      }
      return '';
    };
    expect(problem('postgres://u123_app:app-pw@127.0.0.1:5432/u123_cloudy')).toMatch(/mysql:\/\/USER:PASSWORD/);
    expect(problem('mysql://u123_app:app-pw@127.0.0.1:3306/u123_cloudy?multipleStatements=true')).toMatch(/no \?options/);
    // A second login is a second user on the same database, never another database.
    expect(problem('mysql://u123_app:app-pw@127.0.0.1:3306/u123_other')).toMatch(/same database as DATABASE_URL/);
    // A malformed DATABASE_URL is reported once, under its own name.
    try {
      parseConfig({ ...secrets(), DATABASE_URL: 'postgres://a:b@c/d', APP_DATABASE_URL: app });
      expect.unreachable();
    } catch (err) {
      expect((err as ConfigError).issues.map((i) => i.path)).toEqual(['DATABASE_URL']);
    }
  });

  it('reads what a login may do from its grants without ever looking at the password hash or the account', () => {
    const hash = '*2470C0C06DEE42FD1618BB99005ADCA2EC9D1E19';
    const usage = `GRANT USAGE ON *.* TO \`u123_app\`@\`localhost\` IDENTIFIED BY PASSWORD '${hash}'`;
    // Everything from IDENTIFIED onwards is cut, and the account with it.
    expect(maskGrant(usage)).toBe('GRANT USAGE ON *.*');
    expect(maskGrant('GRANT SELECT, INSERT ON `u123_cloudy`.* TO `u123_app`@`10.0.0.7`')).toBe('GRANT SELECT, INSERT ON `u123_cloudy`.*');
    expect(maskGrant("GRANT ALL PRIVILEGES ON *.* TO `root`@`%` identified via mysql_native_password using 'x' WITH GRANT OPTION")).toBe('GRANT ALL PRIVILEGES ON *.*');

    // The restricted login of .env.example: nothing but the four rights the app needs.
    expect(loginRights([usage, 'GRANT SELECT, INSERT, UPDATE, DELETE ON `u123_cloudy`.* TO `u123_app`@`localhost`'], 'u123_cloudy')).toEqual({
      drop: false,
      alter: false,
      trigger: false,
      missing: [],
      roles: false,
    });
    // Hostinger writes the database name with its wildcards escaped.
    expect(loginRights(['GRANT SELECT, INSERT, UPDATE, DELETE ON `u123\\_cloudy`.* TO `u123_app`@`localhost`'], 'u123_cloudy').missing).toEqual([]);
    // The owning login.
    expect(loginRights(['GRANT ALL PRIVILEGES ON `u123\\_cloudy`.* TO `u123_owner`@`localhost`'], 'u123_cloudy')).toMatchObject({ drop: true, alter: true, trigger: true, missing: [] });
    expect(loginRights([`GRANT ALL PRIVILEGES ON *.* TO \`root\`@\`localhost\` IDENTIFIED BY PASSWORD '${hash}' WITH GRANT OPTION`], 'cloudy')).toMatchObject({ drop: true, alter: true, trigger: true, missing: [] });
    // Each of the three is seen by itself, on the database or on one table of it.
    expect(loginRights(['GRANT SELECT, INSERT, UPDATE, DELETE, DROP ON `cloudy`.* TO `a`@`%`'], 'cloudy')).toMatchObject({ drop: true, alter: false, trigger: false });
    expect(loginRights(['GRANT SELECT, INSERT, UPDATE, DELETE ON `cloudy`.* TO `a`@`%`', 'GRANT ALTER ON `cloudy`.`delivery` TO `a`@`%`'], 'cloudy')).toMatchObject({ drop: false, alter: true, trigger: false, missing: [] });
    expect(loginRights(['GRANT SELECT, INSERT, UPDATE, DELETE, TRIGGER ON `cloudy`.* TO `a`@`%`'], 'cloudy')).toMatchObject({ drop: false, alter: false, trigger: true });
    // A grant on another database does not count; a missing right is named; a role is noted.
    expect(loginRights(['GRANT ALL PRIVILEGES ON `other`.* TO `a`@`%`', 'GRANT SELECT, INSERT ON `cloudy`.* TO `a`@`%`', 'GRANT `ops` TO `a`@`%`'], 'cloudy')).toEqual({
      drop: false,
      alter: false,
      trigger: false,
      missing: ['UPDATE', 'DELETE'],
      roles: true,
    });
    // Rights on single tables or columns are not the whole database.
    expect(loginRights(['GRANT SELECT (id, state), UPDATE ON `cloudy`.`delivery` TO `a`@`%`'], 'cloudy').missing).toEqual(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);
    expect(RUNTIME_PRIVILEGES).toEqual(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);
  });

  it('splits the URL into what the driver needs, percent-decoded, and never prints the password', () => {
    expect(parseDatabaseUrl('mysql://u123_cloudy:p%40ss%23w%2Ford%25@127.0.0.1:3307/u123_cloudy')).toEqual({
      host: '127.0.0.1',
      port: 3307,
      user: 'u123_cloudy',
      password: 'p@ss#w/ord%',
      database: 'u123_cloudy',
    });
    expect(parseDatabaseUrl('mariadb://root@localhost/cloudy')).toEqual({ host: 'localhost', port: 3306, user: 'root', password: '', database: 'cloudy' });
    expect(parseDatabaseUrl('mysql://root:pw@[::1]:3306/cloudy').host).toBe('::1');
    expect(databaseUrlProblem(DEV_DATABASE_URL)).toBeNull();
    for (const bad of ['postgres://a:super-secret@h/db', 'mysql://a:super-secret@h/db?x=1', 'mysql://a:super-secret@h']) {
      expect(() => parseDatabaseUrl(bad)).toThrow(/database URL/);
      try {
        parseDatabaseUrl(bad);
      } catch (err) {
        expect((err as Error).message).not.toContain('super-secret');
      }
    }
    expect(redactDatabaseUrl('mysql://user:super-secret@127.0.0.1:3306/cloudy')).toBe('mysql://user:***@127.0.0.1:3306/cloudy');
    expect(redactDatabaseUrl('nonsense')).toBe('(invalid url)');
  });

  it('lists every problem at once', () => {
    try {
      parseConfig({ PORT: 'abc', MEDIA_PUBLIC_URL: 'http://not-https.example', CLOUDCLIPP_KEK: 'short', LOG_LEVEL: 'loud', DATABASE_URL: 'postgres://a:b@c/d' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const paths = (err as ConfigError).issues.map((i) => i.path);
      expect(paths).toEqual(expect.arrayContaining(['PORT', 'MEDIA_PUBLIC_URL', 'CLOUDCLIPP_KEK', 'AUTH_SECRET', 'LOG_LEVEL', 'DATABASE_URL']));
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
    expect(schemaKeys).toContain('DATABASE_URL');
    expect(schemaKeys).toContain('APP_DATABASE_URL');
    expect(schemaKeys).not.toContain('WORKER_DATABASE_URL');
    const example = readFileSync(join(REPO_ROOT, '.env.example'), 'utf8').replace(/\r\n/g, '\n');
    expect(example).toBe(renderEnvExample());
    expect(example).toContain(`DATABASE_URL=${DEV_DATABASE_URL}`);
    // Both forms are documented: one login (the default), or a restricted second one and its rights.
    expect(example).toMatch(/^APP_DATABASE_URL=$/m);
    expect(example).toMatch(/SELECT, INSERT, UPDATE and DELETE/);
    expect(example).toMatch(/Leave empty to run everything on DATABASE_URL/);
    expect(example).not.toMatch(/postgres/i);
  });

  it('takes an optional outbound proxy (OUTBOUND_PROXY_URL) and the country it must exit in', () => {
    // Not set by default: requests leave from this server's own address.
    const plain = parseConfig({ ...secrets() });
    expect(plain.OUTBOUND_PROXY_URL).toBeUndefined();
    expect(plain.OUTBOUND_PROXY_COUNTRY).toBeUndefined();
    for (const raw of ['', '   ']) expect(parseConfig({ ...secrets(), OUTBOUND_PROXY_URL: raw }).OUTBOUND_PROXY_URL).toBeUndefined();

    const set = parseConfig({ ...secrets(), OUTBOUND_PROXY_URL: 'http://cloudy:p%40ss@203.0.113.7:8080', OUTBOUND_PROXY_COUNTRY: 'us' });
    expect(set.OUTBOUND_PROXY_URL).toBe('http://cloudy:p%40ss@203.0.113.7:8080');
    expect(set.OUTBOUND_PROXY_COUNTRY).toBe('US');

    // A problem is described and never repeats the address: it holds the proxy's password.
    for (const value of ['socks5://cloudy:S3cretPw@203.0.113.7:1080', 'cloudy:S3cretPw@203.0.113.7:8080', 'http://cloudy:S3cretPw@203.0.113.7:8080/path']) {
      let message = '';
      try {
        parseConfig({ ...secrets(), OUTBOUND_PROXY_URL: value });
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        message = (err as ConfigError).message;
      }
      expect(message, 'a bad address is refused').toContain('OUTBOUND_PROXY_URL');
      expect(message).not.toContain('S3cretPw');
    }
    expect(() => parseConfig({ ...secrets(), OUTBOUND_PROXY_URL: 'socks5://203.0.113.7:1080' })).toThrow(/SOCKS/);

    // A country with no proxy is a half-made setup: refuse to start rather than post directly.
    expect(() => parseConfig({ ...secrets(), OUTBOUND_PROXY_COUNTRY: 'US' })).toThrow(/OUTBOUND_PROXY_COUNTRY.*needs OUTBOUND_PROXY_URL/s);
    expect(() => parseConfig({ ...secrets(), OUTBOUND_PROXY_URL: 'http://203.0.113.7:8080', OUTBOUND_PROXY_COUNTRY: 'USA' })).toThrow(/two-letter/);
  });

  it('points the migrations folder at the MariaDB schema', () => {
    expect(MIGRATIONS_DIR.replace(/\\/g, '/')).toMatch(/apps\/server\/src\/db\/migrations-mariadb$/);
  });
});
