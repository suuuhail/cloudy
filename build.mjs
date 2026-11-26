/**
 * Build step run by Hostinger (`npm run build`) and locally. It turns the Cloudy app in `app/`
 * into files Hostinger can run directly (docs/PLAN.md §3.7):
 *
 *   dist/server.js        the website: API, web app and signed media (the site's entry file)
 *   dist/engine-tick.js   the publisher, started every minute by cron
 *   dist/submit-tick.js   Content Rewards submissions (ADR 0013), started every minute by cron
 *   dist/migrate.js       creates or updates the database tables (run by hand, once per change)
 *   dist/browser-check.js the hosting test for Chrome inside Cloudy (run by hand, docs/browser-test.md)
 *   dist/web/             the built web app
 *   dist/migrations/      the SQL files dist/migrate.js applies
 *   dist/build-info.json  what was built, and whether the two modules left outside load
 *
 * Steps:
 * 1. install the app's own packages in `app/` (only when they are not there yet: on Hostinger
 *    every build, on a developer's PC never);
 * 2. build the web app with Vite;
 * 3. bundle the server with esbuild. Everything is bundled except `mysql2` and `sharp` (sharp has
 *    a compiled part), and Chrome's `playwright-core` and `@sparticuz/chromium`, which load from
 *    the root `node_modules` at run time;
 * 4. copy the web app and the migrations next to the bundles.
 *
 * No secret, host name or folder path is written into `dist/` (the folder path on Hostinger
 * holds the account name).
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const APP = 'app';
const SERVER = `${APP}/apps/server`;

function run(command, args, cwd) {
  console.log(`> (${cwd}) ${command} ${args.join(' ')}`);
  // shell: npm is a .cmd file on Windows.
  const res = spawnSync(command, args, { cwd, stdio: 'inherit', shell: true });
  if (res.status !== 0) {
    console.error(`build: "${command} ${args.join(' ')}" failed`);
    process.exit(res.status ?? 1);
  }
}

// 1. The app's packages (with the development ones: Vite and TypeScript build the web app).
if (!existsSync(`${APP}/node_modules`)) run('npm', ['ci', '--include=dev', '--no-audit', '--no-fund'], APP);

// 2. The web app.
run('npm', ['run', 'build'], APP);
if (!existsSync(`${APP}/apps/web/dist/index.html`)) {
  console.error('build: the web app was not built (app/apps/web/dist/index.html is missing)');
  process.exit(1);
}

// 3. The server bundles. Start clean, so a file from an older build is never served or run.
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });

await build({
  entryPoints: {
    server: `${SERVER}/src/main.ts`,
    'engine-tick': `${SERVER}/src/cron/publisher.ts`,
    migrate: `${SERVER}/src/cli/migrate.ts`,
    // The hosting test for Chrome inside Cloudy (docs/browser-test.md): run once from cron.
    'browser-check': `${SERVER}/src/cli/browser-check.ts`,
    // Content Rewards submissions (ADR 0013): a cron job every minute, next to engine-tick.
    'submit-tick': `${SERVER}/src/cron/submitter.ts`,
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // Chrome's two packages load from the root node_modules too: the Chromium one finds its packed
  // Chrome next to its own code, and Playwright reads files of its own at run time.
  external: ['mysql2', 'mysql2/promise', 'sharp', 'pino-pretty', 'playwright-core', '@sparticuz/chromium'],
  // Tells the code it runs as a bundle: paths.ts then finds dist/web and dist/migrations, and a
  // command-line module knows it is the entry point only in its own file (cli/is-main.ts).
  define: { __CLOUDY_BUNDLE__: 'true' },
  // Some bundled packages are CommonJS and call require() for Node's own modules.
  banner: {
    js: [
      "import { createRequire as __cloudyCreateRequire } from 'node:module';",
      "import { fileURLToPath as __cloudyFileURLToPath } from 'node:url';",
      "import { dirname as __cloudyDirname } from 'node:path';",
      'const require = __cloudyCreateRequire(import.meta.url);',
      'const __filename = __cloudyFileURLToPath(import.meta.url);',
      'const __dirname = __cloudyDirname(__filename);',
    ].join('\n'),
  },
  legalComments: 'none',
  logLevel: 'info',
});

// 4. What the bundles read from disk.
cpSync(`${APP}/apps/web/dist`, 'dist/web', { recursive: true });
mkdirSync('dist/migrations', { recursive: true });
for (const file of readdirSync(`${SERVER}/src/db/migrations-mariadb`)) {
  if (file.endsWith('.sql')) cpSync(`${SERVER}/src/db/migrations-mariadb/${file}`, `dist/migrations/${file}`);
}

/** What the build machine looked like, so a failed start can be told from a failed build. */
async function loads(name) {
  try {
    await import(name);
    return 'ok';
  } catch (err) {
    return `failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`;
  }
}

/**
 * Did an optional package bring the program it should (the video tools, ADR 0007)? Only "ok" or
 * what is wrong: the program's path is not written down, because on Hostinger it holds the account name.
 */
async function bringsProgram(name, pathOf) {
  try {
    const found = pathOf((await import(name)).default);
    return typeof found === 'string' && existsSync(found) ? 'ok' : 'missing: the package is installed but its program is not there';
  } catch (err) {
    return `failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`;
  }
}

/** Did `@sparticuz/chromium` bring its packed Chrome? Only its files are looked at; nothing is unpacked. */
function packedChrome() {
  try {
    const entry = createRequire(import.meta.url).resolve('@sparticuz/chromium');
    return existsSync(join(dirname(entry), '..', 'bin', 'chromium.br')) ? 'ok' : 'missing: the package is installed but its packed Chrome is not there';
  } catch (err) {
    return `failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`;
  }
}

const info = {
  builtAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  migrations: readdirSync('dist/migrations').length,
  modules: { sharp: await loads('sharp'), mysql2: await loads('mysql2/promise') },
  // Optional: without them videos cannot be checked (the website says so when one is uploaded).
  videoTools: {
    ffmpeg: await bringsProgram('ffmpeg-static', (exported) => exported),
    ffprobe: await bringsProgram('@ffprobe-installer/ffprobe', (exported) => exported?.path),
  },
  // Optional: Chrome for browser work on the server (docs/browser-test.md). The packed Chrome only
  // runs on Linux x64; this says whether the files arrived, not whether it starts.
  browser: {
    playwright: await loads('playwright-core'),
    chrome: packedChrome(),
  },
};
await writeFile('dist/build-info.json', JSON.stringify(info, null, 2));
console.log('build-info:', JSON.stringify(info));
