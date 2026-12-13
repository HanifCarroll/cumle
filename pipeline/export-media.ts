// Encodes episode videos into compact 36k mono AAC .m4a + 10x10 WebP scene sprite sheets,
// uploads them to R2 bucket cumle-media, and records available episodes in D1 meta ('media').
// Usage: bun run pipeline/export-media.ts --episodes 1-10 [--videos /path/to/videos] [--remote-ssh host] [--concurrency 2] [--force]
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_VIDEO_DIR = join(process.env.HOME ?? '', 'Documents/Video/Leyla ile Mecnun');
const WORK_DIR = '/tmp/cumle-media-work';
const BUCKET = 'cumle-media';
const log = (m: string) => console.log(`[export-media] ${m}`);

type MediaMeta = {
  episodes: number[];
  intervalSec: number;
  cols: number;
  rows: number;
  w: number;
  h: number;
};

function parseEpisodeSpec(spec: string): number[] {
  if (spec === 'all') return Array.from({ length: 104 }, (_, i) => i + 1);
  const out = new Set<number>();
  for (const part of spec.split(',').map(s => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)-(\d+)$/);
    if (m) {
      const a = Number(m[1]), b = Number(m[2]);
      for (let e = Math.max(1, a); e <= Math.min(104, b); e++) out.add(e);
    } else if (/^\d+$/.test(part)) {
      const e = Number(part);
      if (e >= 1 && e <= 104) out.add(e);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function discoverLocalVideos(videoRoot: string): Map<number, string> {
  const map = new Map<number, string>();
  try {
    for (const season of readdirSync(videoRoot)) {
      const dir = join(videoRoot, season);
      if (!statSync(dir).isDirectory()) continue;
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.webm')) continue;
        const m = f.match(/^(\d{3})\s*-/);
        if (m) map.set(Number(m[1]), join(dir, f));
      }
    }
  } catch { /* ignore */ }
  return map;
}

function discoverRemoteVideos(sshHost: string): Map<number, string> {
  const map = new Map<number, string>();
  const r = Bun.spawnSync(['ssh', '-o', 'BatchMode=yes', sshHost, 'find ~/Movies -maxdepth 3 -name "*.webm" 2>/dev/null'], { stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) return map;
  for (const line of r.stdout.toString().split('\n').map(s => s.trim()).filter(Boolean)) {
    const base = line.split('/').pop() ?? '';
    const m = base.match(/^(\d{3})\s*-/);
    if (m) map.set(Number(m[1]), line);
  }
  return map;
}

async function runAsync(cmd: string[], env?: Record<string, string | undefined>): Promise<{ exitCode: number; out: string }> {
  const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, CI: '1', ...env } });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, out: `${stdout}\n${stderr}` };
}

function readRemoteMeta(): MediaMeta {
  const r = Bun.spawnSync(['bunx', 'wrangler', 'd1', 'execute', 'cumle', '--remote', '--json', '--command', "SELECT value FROM meta WHERE key = 'media';"], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, CI: '1' },
  });
  if (r.exitCode === 0) {
    try {
      const raw = JSON.parse(r.stdout.toString().slice(r.stdout.toString().indexOf('[')))?.[0]?.results?.[0]?.value;
      if (raw) return JSON.parse(raw) as MediaMeta;
    } catch { /* default */ }
  }
  return { episodes: [], intervalSec: 4, cols: 10, rows: 10, w: 320, h: 180 };
}

function writeRemoteMeta(episodes: number[]): boolean {
  const val: MediaMeta = { episodes: [...new Set(episodes)].sort((a, b) => a - b), intervalSec: 4, cols: 10, rows: 10, w: 320, h: 180 };
  const lit = JSON.stringify(val).replace(/'/g, "''");
  const sql = `INSERT OR REPLACE INTO meta (key, value) VALUES ('media', '${lit}');`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = Bun.spawnSync(['bunx', 'wrangler', 'd1', 'execute', 'cumle', '--remote', '--yes', '--command', sql], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, CI: '1' },
    });
    if (r.exitCode === 0) return true;
    Bun.sleepSync(4000);
  }
  return false;
}

async function putObject(key: string, filePath: string, contentType: string): Promise<void> {
  let lastErr = '';
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await runAsync(['bunx', 'wrangler', 'r2', 'object', 'put', `${BUCKET}/${key}`, '--file', filePath, '--content-type', contentType, '--remote']);
    if (r.exitCode === 0) return;
    lastErr = r.out.slice(-240);
    await new Promise(res => setTimeout(res, 2500 * (attempt + 1)));
  }
  throw new Error(`R2 upload failed for ${key}: ${lastErr}`);
}

async function processEpisode(ep: number, localPath: string | undefined, remotePath: string | undefined, remoteSsh: string | undefined): Promise<boolean> {
  const padEp = String(ep).padStart(3, '0');
  const epDir = join(WORK_DIR, `ep${padEp}`);
  rmSync(epDir, { recursive: true, force: true });
  mkdirSync(epDir, { recursive: true });

  let src = localPath;
  let copiedTemp = false;
  try {
    if (!src) {
      if (!remotePath || !remoteSsh) { log(`ep ${ep}: no local video found, skipping`); return false; }
      src = join(epDir, `src-${padEp}.webm`);
      copiedTemp = true;
      log(`ep ${ep}: copying from ${remoteSsh}...`);
      const quoted = "'" + remotePath.replace(/'/g, "'\\''") + "'";
      const proc = Bun.spawn(['ssh', '-o', 'BatchMode=yes', remoteSsh, `cat ${quoted}`], {
        stdout: Bun.file(src),
        stderr: 'pipe',
        env: { ...process.env, CI: '1' },
      });
      const [errOut, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      if (exitCode !== 0) { log(`ep ${ep}: ssh copy failed: ${errOut.slice(-200)}`); return false; }
    }

    const audioOut = join(epDir, `ep${padEp}.m4a`);
    const [audRes, frameRes] = await Promise.all([
      runAsync([
        'ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-threads', '2',
        '-i', src, '-vn', '-ac', '1', '-ar', '24000', '-c:a', 'aac', '-b:a', '36k', '-movflags', '+faststart', audioOut,
      ]),
      runAsync([
        'ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-threads', '2',
        '-skip_frame', 'nokey', '-i', src, '-vf', 'fps=0.25,scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,tile=10x10',
        join(epDir, 'sheet-%02d.png'),
      ]),
    ]);

    if (copiedTemp) rmSync(src, { force: true });
    if (audRes.exitCode !== 0 || frameRes.exitCode !== 0) {
      log(`ep ${ep}: ffmpeg failed audio=${audRes.exitCode} frame=${frameRes.exitCode}`);
      return false;
    }

    const pngs = readdirSync(epDir).filter(f => f.startsWith('sheet-') && f.endsWith('.png')).sort();
    const webps: string[] = [];
    for (const png of pngs) {
      const pngPath = join(epDir, png);
      const webpName = png.replace(/\.png$/, '.webp');
      const webpPath = join(epDir, webpName);
      const cw = await runAsync(['cwebp', '-quiet', '-q', '72', pngPath, '-o', webpPath]);
      rmSync(pngPath, { force: true });
      if (cw.exitCode !== 0) { log(`ep ${ep}: cwebp failed on ${png}`); return false; }
      webps.push(webpName);
    }

    const uploads: { key: string; file: string; ct: string }[] = [
      { key: `audio/ep${padEp}.m4a`, file: audioOut, ct: 'audio/mp4' },
      ...webps.map(w => ({ key: `sheets/ep${padEp}/${w}`, file: join(epDir, w), ct: 'image/webp' })),
    ];

    // Upload 2 objects at a time per episode to keep Cloudflare API concurrency calm.
    for (let i = 0; i < uploads.length; i += 2) {
      await Promise.all(uploads.slice(i, i + 2).map(u => putObject(u.key, u.file, u.ct)));
    }
    log(`ep ${ep}: done (audio + ${webps.length} sheets)`);
    return true;
  } finally {
    rmSync(epDir, { recursive: true, force: true });
  }
}

async function main() {
  const epIdx = process.argv.indexOf('--episodes');
  const concIdx = process.argv.indexOf('--concurrency');
  const vidIdx = process.argv.indexOf('--videos');
  const sshIdx = process.argv.indexOf('--remote-ssh');
  const videoRoot = (vidIdx > 0 ? process.argv[vidIdx + 1] : undefined) ?? process.env.CUMLE_VIDEO_DIR ?? DEFAULT_VIDEO_DIR;
  const remoteSsh = (sshIdx > 0 ? process.argv[sshIdx + 1] : undefined) ?? process.env.CUMLE_REMOTE_VIDEO_SSH;
  const epSpec = epIdx > 0 ? process.argv[epIdx + 1] : '1-10';
  const concurrency = Math.max(1, Math.min(4, concIdx > 0 ? Number(process.argv[concIdx + 1]) || 2 : 2));
  const force = process.argv.includes('--force');

  const requested = parseEpisodeSpec(epSpec);
  const existing = readRemoteMeta();
  const doneSet = new Set(existing.episodes);
  const todo = force ? requested : requested.filter(e => !doneSet.has(e));
  log(`requested=${requested.length}, already_uploaded=${doneSet.size}, todo=${todo.length}, concurrency=${concurrency}`);
  if (!todo.length) return 0;

  const localVideos = discoverLocalVideos(videoRoot);
  const needRemote = Boolean(remoteSsh) && todo.some(e => !localVideos.has(e));
  const remoteVideos = needRemote && remoteSsh ? discoverRemoteVideos(remoteSsh) : new Map<number, string>();
  log(`sources: local=${localVideos.size}, remote=${remoteVideos.size}`);

  mkdirSync(WORK_DIR, { recursive: true });
  let cursor = 0;
  let metaChain = Promise.resolve();
  const flushMeta = () => {
    const snapshot = [...doneSet];
    metaChain = metaChain.then(() => { writeRemoteMeta(snapshot); });
    return metaChain;
  };

  async function worker() {
    while (cursor < todo.length) {
      const ep = todo[cursor++];
      try {
        const ok = await processEpisode(ep, localVideos.get(ep), remoteVideos.get(ep), remoteSsh);
        if (ok) {
          doneSet.add(ep);
          await flushMeta();
        }
      } catch (err) {
        log(`ep ${ep}: failed (${err instanceof Error ? err.message : String(err)})`);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (!writeRemoteMeta([...doneSet])) {
    log('failed to update D1 meta.media');
    return 1;
  }
  log(`finished wave: total uploaded episodes = ${doneSet.size}`);
  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
