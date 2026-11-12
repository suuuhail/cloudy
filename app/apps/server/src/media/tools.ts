/**
 * ffmpeg / ffprobe runner: child_process.spawn with an argument array (never a shell), a hard
 * timeout, an optional AbortSignal, bounded stdout capture and the tail of stderr for logs.
 */
import { spawn } from 'node:child_process';
import { ToolError } from './errors';

export interface RunToolOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Max bytes of stdout kept (default 4 MB). More is an error. */
  maxStdoutBytes?: number;
  /** Bytes of stderr kept (the tail; default 16 KB). */
  stderrTailBytes?: number;
}

export interface RunToolResult {
  stdout: Buffer;
  stderrTail: string;
}

/** A short tool name for errors and logs (never the full path). */
function toolName(cmd: string): string {
  const base = cmd.split(/[\\/]/).pop() ?? cmd;
  return base.replace(/\.exe$/i, '') || 'tool';
}

export function runTool(cmd: string, args: readonly string[], opts: RunToolOptions): Promise<RunToolResult> {
  const name = toolName(cmd);
  const maxOut = opts.maxStdoutBytes ?? 4 * 1024 * 1024;
  const tailBytes = opts.stderrTailBytes ?? 16 * 1024;
  return new Promise<RunToolResult>((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new ToolError(name, 'aborted'));
      return;
    }
    let settled = false;
    const out: Buffer[] = [];
    let outBytes = 0;
    let errTail = Buffer.alloc(0);
    let failure: ToolError | null = null;

    const child = spawn(cmd, [...args], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

    const kill = (reason: ToolError) => {
      if (failure) return;
      failure = reason;
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => kill(new ToolError(name, 'timeout')), opts.timeoutMs);
    const onAbort = () => kill(new ToolError(name, 'aborted'));
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (err: Error | null, result?: RunToolResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else if (result) resolve(result);
    };

    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > maxOut) {
        kill(new ToolError(name, 'exit', { stderrTail: 'stdout limit exceeded' }));
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errTail = Buffer.concat([errTail, chunk]);
      if (errTail.length > tailBytes) errTail = errTail.subarray(errTail.length - tailBytes);
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      finish(new ToolError(name, err.code === 'ENOENT' ? 'missing' : 'spawn', { cause: err }));
    });
    child.on('close', (code) => {
      const stderrTail = errTail.toString('utf8');
      if (failure) {
        finish(new ToolError(failure.tool, failure.reason, { exitCode: code, stderrTail: failure.stderrTail || stderrTail }));
        return;
      }
      if (code !== 0) {
        finish(new ToolError(name, 'exit', { exitCode: code, stderrTail }));
        return;
      }
      finish(null, { stdout: Buffer.concat(out), stderrTail });
    });
  });
}

export interface MediaToolPaths {
  ffmpegPath: string;
  ffprobePath: string;
}

export interface MediaToolCapabilities {
  ffmpeg: boolean;
  ffprobe: boolean;
  /** zscale + tonemap filters (HDR -> SDR tone mapping). */
  toneMap: boolean;
  libx264: boolean;
  ffmpegVersion: string | null;
  detail: string;
}

/** Checks the tools once: versions, the x264 encoder and the tone-mapping filters. */
export async function detectToolCapabilities(paths: MediaToolPaths): Promise<MediaToolCapabilities> {
  const caps: MediaToolCapabilities = { ffmpeg: false, ffprobe: false, toneMap: false, libx264: false, ffmpegVersion: null, detail: '' };
  const problems: string[] = [];
  try {
    const v = await runTool(paths.ffmpegPath, ['-hide_banner', '-version'], { timeoutMs: 15_000 });
    caps.ffmpeg = true;
    caps.ffmpegVersion = /ffmpeg version (\S+)/.exec(v.stdout.toString('utf8'))?.[1] ?? null;
  } catch {
    problems.push('ffmpeg not found (set FFMPEG_PATH)');
  }
  try {
    await runTool(paths.ffprobePath, ['-hide_banner', '-version'], { timeoutMs: 15_000 });
    caps.ffprobe = true;
  } catch {
    problems.push('ffprobe not found (set FFPROBE_PATH)');
  }
  if (caps.ffmpeg) {
    try {
      const f = (await runTool(paths.ffmpegPath, ['-hide_banner', '-filters'], { timeoutMs: 15_000 })).stdout.toString('utf8');
      caps.toneMap = /\szscale\s/.test(f) && /\stonemap\s/.test(f);
      const e = (await runTool(paths.ffmpegPath, ['-hide_banner', '-encoders'], { timeoutMs: 15_000 })).stdout.toString('utf8');
      caps.libx264 = /\slibx264\s/.test(e);
    } catch {
      problems.push('could not list ffmpeg filters/encoders');
    }
    if (!caps.libx264) problems.push('ffmpeg has no libx264 encoder (video fixes unavailable)');
    if (!caps.toneMap) problems.push('ffmpeg has no zscale/tonemap filters (HDR is converted without tone mapping)');
  }
  caps.detail = problems.length ? problems.join('; ') : `ffmpeg ${caps.ffmpegVersion ?? ''} with libx264 and tone mapping`.trim();
  return caps;
}
