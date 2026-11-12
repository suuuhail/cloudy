/**
 * `npm run clean-room`: runs tools/clean-room/check.sh with a real bash. On Windows, npm scripts run
 * under cmd.exe, where `bash` may resolve to the WSL launcher; prefer Git for Windows' bash.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The check lives at the repository root (one level above app/) and scans the whole repository.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(ROOT, 'tools', 'clean-room', 'check.sh');

function findBash(): string {
  if (process.env.CLEAN_ROOM_BASH) return process.env.CLEAN_ROOM_BASH;
  if (process.platform !== 'win32') return 'bash';
  const candidates = [
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
    join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Git', 'bin', 'bash.exe'),
  ];
  // Derive from `git --exec-path` (…/Git/mingw64/libexec/git-core -> …/Git/bin/bash.exe).
  const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
  if (git.status === 0 && git.stdout) {
    candidates.unshift(resolve(git.stdout.trim(), '..', '..', '..', 'bin', 'bash.exe'));
  }
  const found = candidates.find((c) => c && existsSync(c));
  if (!found) {
    console.error('clean-room: Git Bash not found. Install Git for Windows or set CLEAN_ROOM_BASH to a bash executable.');
    process.exit(2);
  }
  return found;
}

const res = spawnSync(findBash(), [SCRIPT.replace(/\\/g, '/'), ROOT.replace(/\\/g, '/')], { stdio: 'inherit' });
process.exit(res.status ?? 1);
