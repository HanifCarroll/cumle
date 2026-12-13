// Prepares per-episode subtitle transcripts and runs MMS_FA forced audio alignment via uv + PyTorch.
// Usage:
//   bun pipeline/align-audio.ts --episodes 55 [--videos /path/to/subtitles] [--data data] [--force] [--keep-audio]
//   bun pipeline/align-audio.ts --episodes 1-104 [--data data] [--force] [--refine-existing] [--keep-audio] [--work-dir /tmp/cumle-align]
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { cleanTr, parseSrt, sentenceId, sentenceKey, sentences } from './srt';

const log = (m: string) => console.log(`[align-audio] ${m}`);

export function parseEpisodeSpec(spec: string): number[] {
  if (spec === 'all') return Array.from({ length: 104 }, (_, i) => i + 1);
  const out = new Set<number>();
  for (const part of spec.split(',').map(s => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)-(\d+)$/);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      for (let e = Math.max(1, a); e <= Math.min(104, b); e++) out.add(e);
    } else if (/^\d+$/.test(part)) {
      const e = Number(part);
      if (e >= 1 && e <= 104) out.add(e);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function discoverTrSrts(videoRoot: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const season of readdirSync(videoRoot).filter(d => d.startsWith('Season')).sort()) {
    const dir = join(videoRoot, season);
    for (const file of readdirSync(dir).filter(f => f.endsWith('.tr.srt')).sort()) {
      const ep = Number(file.slice(0, 3));
      if (Number.isInteger(ep)) map.set(ep, join(dir, file));
    }
  }
  return map;
}

async function main() {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const spec = arg('--episodes');
  if (!spec) {
    console.error('Usage: bun pipeline/align-audio.ts --episodes <55|1-104|all> [--data data] [--force] [--keep-audio]');
    process.exit(1);
  }
  const targetEps = parseEpisodeSpec(spec);
  if (!targetEps.length) {
    console.error(`No valid episodes in --episodes ${spec}`);
    process.exit(1);
  }

  const dataDir = resolve(arg('--data') ?? 'data');
  const force = process.argv.includes('--force');
  const refineExisting = process.argv.includes('--refine-existing');
  const keepAudio = process.argv.includes('--keep-audio');
  const fixesFile = join(dataDir, 'tr-fixes.json');
  if (!existsSync(fixesFile)) {
    console.error(`STOPPED: ${fixesFile} is missing`);
    process.exit(1);
  }
  const fixes = JSON.parse(readFileSync(fixesFile, 'utf8')) as Record<string, string>;

  const videoRoot = resolve(arg('--videos') ?? process.env.CUMLE_VIDEO_DIR ?? join(homedir(), 'Documents/Video/Leyla ile Mecnun'));
  if (!existsSync(videoRoot)) {
    console.error(`STOPPED: subtitle directory not found: ${videoRoot} (pass --videos <dir> or set CUMLE_VIDEO_DIR)`);
    process.exit(1);
  }
  const srts = discoverTrSrts(videoRoot);

  const alignedDir = join(dataDir, 'aligned');
  const workDir = resolve(arg('--work-dir') ?? '/tmp/cumle-align');
  const inDir = join(workDir, 'in');
  const audioDir = join(workDir, 'audio');
  mkdirSync(alignedDir, { recursive: true });
  mkdirSync(inDir, { recursive: true });
  mkdirSync(audioDir, { recursive: true });

  const manifestEntries: {
    ep: number;
    audioPath: string;
    r2Key: string;
    inputPath: string;
    outputPath: string;
    deleteAudioAfter: boolean;
  }[] = [];

  for (const ep of targetEps) {
    const pad = String(ep).padStart(3, '0');
    const outputPath = join(alignedDir, `ep${pad}.json`);
    if (!force && !refineExisting && existsSync(outputPath)) continue;

    const srtPath = srts.get(ep);
    if (!srtPath) {
      log(`skip ep ${ep}: missing .tr.srt under ${videoRoot}`);
      continue;
    }

    const parsed = sentences(parseSrt(readFileSync(srtPath, 'utf8')));
    const items: { idx: number; id: number; tr: string; cueStartMs: number; cueEndMs: number }[] = [];
    for (const s of parsed) {
      const key = sentenceKey(s.text);
      if (!key) continue;
      const id = await sentenceId(key);
      const tr = fixes[id] ?? cleanTr(s.text);
      items.push({ idx: items.length, id, tr, cueStartMs: s.startMs, cueEndMs: s.endMs });
    }

    const inputPath = join(inDir, `ep${pad}.json`);
    writeFileSync(inputPath, JSON.stringify({ ep, items }));
    manifestEntries.push({
      ep,
      audioPath: join(audioDir, `ep${pad}.m4a`),
      r2Key: `audio/ep${pad}.m4a`,
      inputPath,
      outputPath,
      deleteAudioAfter: !keepAudio,
    });
  }

  if (!manifestEntries.length) {
    log(`all ${targetEps.length} requested episode(s) already aligned in ${alignedDir}`);
    return;
  }

  const manifestPath = join(workDir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ episodes: manifestEntries }, null, 2));
  log(`aligning ${manifestEntries.length} episode(s) via uv + PyTorch MMS_FA`);

  const scriptPath = resolve(import.meta.dir, 'align-audio.py');
  const proc = Bun.spawnSync(
    ['uv', 'run', '--python', '3.12', '--with', 'torch==2.8.0', '--with', 'torchaudio==2.8.0', scriptPath, '--manifest', manifestPath, ...(refineExisting ? ['--refine-existing'] : [])],
    {
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, PYTHONWARNINGS: 'ignore' },
    },
  );
  if (proc.exitCode !== 0) {
    process.exit(proc.exitCode ?? 1);
  }
}

if (import.meta.main) {
  await main();
}
