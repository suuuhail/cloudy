/**
 * System check: what the server gives a Node process (versions, paths, limits, disk),
 * whether the candidate data folders survive deploys, and the exact cron commands to paste.
 * Environment variable names are listed; their values never are.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildId,
  bundleDir,
  candidateDataDirs,
  checkDataDir,
  diskSpace,
  hostingerPaths,
  primaryDataDir,
  readBuildInfo,
  type Json,
} from '../lib/data';

const HOSTINGER_NODE_MAJORS = [18, 20, 22, 24];
const CRON_COMMAND_LIMIT = 255;

function hostingerNode(major: number): string {
  return `/opt/alt/alt-nodejs${major}/root/bin/node`;
}

async function readText(file: string, maxChars = 4000): Promise<string | null> {
  try {
    return (await readFile(file, 'utf8')).slice(0, maxChars);
  } catch {
    return null;
  }
}

function shell(command: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('sh', ['-c', command], { timeout: 5000, maxBuffer: 256 * 1024 }, (err, stdout) => {
      resolve(err ? null : stdout.slice(0, 4000));
    });
  });
}

function glibcVersion(): string | null {
  try {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
    return report?.header?.glibcVersionRuntime ?? null;
  } catch {
    return null;
  }
}

/** The cron commands for this server, built from its real paths, with their lengths checked. */
export function cronCommands(): Json {
  const hostinger = hostingerPaths();
  const major = Number(process.versions.node.split('.')[0]);
  const altNode = hostingerNode(major);
  const node = existsSync(altNode) ? altNode : process.execPath;
  const appDir = hostinger?.appDir ?? path.resolve(bundleDir, '..').split(path.sep).join('/');
  const envFile = hostinger?.envFile ?? path.resolve('.env').split(path.sep).join('/');
  const command = (script: string, args = ''): Json => {
    const text = `${node} --env-file=${envFile} ${appDir}/dist/${script}${args ? ` ${args}` : ''}`;
    return { command: text, length: text.length, fitsLimit: text.length <= CRON_COMMAND_LIMIT };
  };
  return {
    onHostinger: hostinger !== null,
    node,
    nodeExists: existsSync(node),
    envFile,
    envFileExists: existsSync(envFile),
    tickScriptExists: existsSync(`${appDir}/dist/cron-tick.js`),
    everyMinute: { schedule: '* * * * *', ...command('cron-tick.js') },
    overlapTest: { schedule: '* * * * *', note: 'Optional: runs 100 s, so every other run should be skipped by the lock.', ...command('cron-tick.js', '--hold=100') },
    thirtyMinuteLimit: { schedule: 'once, a few minutes from now', note: 'Delete the job after it has run once.', ...command('cron-long.js') },
  };
}

export async function systemCheck(listen: Json): Promise<Json> {
  const hostinger = hostingerPaths();
  const memory = process.memoryUsage();
  const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024);
  const user = (() => {
    try {
      const info = os.userInfo();
      return { username: info.username, uid: info.uid, home: info.homedir, shell: info.shell };
    } catch {
      return null;
    }
  })();

  const dataDirs = candidateDataDirs().map((dir) => checkDataDir(dir));
  const primary = primaryDataDir();

  return {
    buildId,
    build: readBuildInfo(),
    node: {
      version: process.version,
      execPath: process.execPath,
      openssl: process.versions.openssl,
      glibc: glibcVersion(),
      hostingerBinaries: Object.fromEntries(HOSTINGER_NODE_MAJORS.map((m) => [`node${m}`, existsSync(hostingerNode(m))])),
    },
    os: { platform: process.platform, arch: process.arch, release: os.release(), hostname: os.hostname(), uptimeHours: Math.round(os.uptime() / 3600) },
    user,
    paths: {
      cwd: process.cwd(),
      bundleDir,
      home: os.homedir(),
      tmp: os.tmpdir(),
      hostinger,
      nodeModulesNextToApp: existsSync(path.resolve(bundleDir, '..', 'node_modules')),
    },
    listen,
    cpu: { count: os.cpus().length, model: os.cpus()[0]?.model ?? null, loadAverage: os.loadavg().map((n) => Math.round(n * 100) / 100) },
    memory: { totalMb: mb(os.totalmem()), freeMb: mb(os.freemem()), processRssMb: mb(memory.rss), heapUsedMb: mb(memory.heapUsed) },
    limits: {
      procSelfLimits: await readText('/proc/self/limits'),
      ulimit: await shell('ulimit -a'),
      cgroup: await readText('/proc/self/cgroup', 1000),
      cgroupMemoryMax: (await readText('/sys/fs/cgroup/memory.max', 100)) ?? (await readText('/sys/fs/cgroup/memory/memory.limit_in_bytes', 100)),
    },
    dataDirs,
    primaryDataDir: primary,
    disk: primary ? await diskSpace(primary) : null,
    envVarNames: Object.keys(process.env).sort(),
    cron: cronCommands(),
  };
}
