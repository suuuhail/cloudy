/**
 * Build step run by Hostinger (`npm run build`) and locally.
 *
 * Bundles our own code plus Hono into three files Hostinger can run directly:
 *   dist/server.js      the web app (the site's entry file)
 *   dist/cron-tick.js   the every-minute cron test
 *   dist/cron-long.js   the 30-minute cron limit test
 *
 * mysql2, nodemailer, sharp and ffmpeg-static stay outside the bundle. They are loaded with
 * import() inside try/catch at run time, so the app still starts, and says what is missing,
 * if node_modules is not there on the server.
 */
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';

await build({
  entryPoints: {
    server: 'spike/src/server.ts',
    'cron-tick': 'spike/src/cron-tick.ts',
    'cron-long': 'spike/src/cron-long.ts',
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['mysql2', 'mysql2/promise', 'nodemailer', 'sharp', 'ffmpeg-static'],
  logLevel: 'info',
});

/** What the build machine looked like, so the app can report whether build and run time match. */
async function loads(name) {
  try {
    await import(name);
    return 'ok';
  } catch (err) {
    return `failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`;
  }
}

let ffmpegStatic = 'not installed';
try {
  const mod = await import('ffmpeg-static');
  const binary = mod.default;
  ffmpegStatic = typeof binary === 'string' && existsSync(binary) ? 'binary present' : 'package present, binary missing';
} catch {
  // optional dependency: its download may be blocked on the build machine
}

const info = {
  builtAt: new Date().toISOString(),
  node: process.version,
  npm: process.env.npm_config_user_agent ?? null,
  platform: process.platform,
  arch: process.arch,
  // No host name and no folder path: on Hostinger the path holds the account name, and this file
  // sits in the app folder. The running app reports both, behind the access key.
  nodeEnv: process.env.NODE_ENV ?? null,
  modules: {
    sharp: await loads('sharp'),
    mysql2: await loads('mysql2/promise'),
    nodemailer: await loads('nodemailer'),
    ffmpegStatic,
  },
};
await writeFile('dist/build-info.json', JSON.stringify(info, null, 2));
console.log('build-info:', JSON.stringify(info.modules));
