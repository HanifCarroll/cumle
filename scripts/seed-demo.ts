// Seeds a local Wrangler/Miniflare D1 database with 18 original synthetic Turkish sentences for offline exploration.
// Usage: bun run seed:demo [--persist-to <dir>]
import { Miniflare } from 'miniflare';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectGrammarTags, GRAMMAR_TAG_IDS, type BreakdownEntry } from '../src/shared/grammar';
import { extractLemmas } from '../src/shared/vocab';
import { words as splitWords } from '../src/shared/words';
import { sentenceId, sentenceKey } from '../pipeline/srt';

type DemoCardSpec = {
  tr: string;
  literal: string;
  colloquial: string;
  level: 'A1' | 'A2' | 'B1' | 'B2';
  type: 'statement' | 'question' | 'imperative' | 'exclamation';
  occ: [number, number, number][];
  breakdown: BreakdownEntry[];
};

export const DEMO_CARDS: readonly DemoCardSpec[] = [
  {
    tr: 'Sabahları sahilde yürümeyi seviyorum.',
    literal: 'mornings-the-at coast-the-at walk-the-ACC love-I.',
    colloquial: 'I love walking along the coast in the mornings.',
    level: 'A1',
    type: 'statement',
    occ: [[1, 4000, 7200]],
    breakdown: [
      { w: 'Sabahları', base: 'sabah', meaning: 'in the mornings', parts: '-lar plural + -ı the' },
      { w: 'sahilde', base: 'sahil', meaning: 'on the coast', parts: '-de on / at' },
      { w: 'yürümeyi', base: 'yürümek', meaning: 'walking (as object)', parts: '-me verbal noun + -y- linking sound + -i object' },
      { w: 'seviyorum', base: 'sevmek', meaning: 'I love', parts: '-iyor now / usually + -um I' },
    ],
  },
  {
    tr: 'Sıcak bir çay içer misin?',
    literal: 'hot a tea drink question-you?',
    colloquial: 'Would you like a hot tea?',
    level: 'A1',
    type: 'question',
    occ: [[1, 11000, 13800], [2, 8500, 11000]],
    breakdown: [
      { w: 'Sıcak', base: 'sıcak', meaning: 'hot', parts: '' },
      { w: 'bir', base: 'bir', meaning: 'a', parts: '' },
      { w: 'çay', base: 'çay', meaning: 'tea', parts: '' },
      { w: 'içer', base: 'içmek', meaning: 'drinks (aorist)', parts: '-er aorist' },
      { w: 'misin', base: 'mi', meaning: 'do you?', parts: '-sin you' },
    ],
  },
  {
    tr: 'İstasyondan eve yürüyerek döndüm.',
    literal: 'station-from home-to walking returned-I.',
    colloquial: 'I walked back home from the station.',
    level: 'A1',
    type: 'statement',
    occ: [[1, 18000, 21200]],
    breakdown: [
      { w: 'İstasyondan', base: 'istasyon', meaning: 'from the station', parts: '-dan from' },
      { w: 'eve', base: 'ev', meaning: 'home / to home', parts: '-e to' },
      { w: 'yürüyerek', base: 'yürümek', meaning: 'by walking', parts: '-y- linking sound + -erek by doing' },
      { w: 'döndüm', base: 'dönmek', meaning: 'I returned', parts: '-dü past + -m I' },
    ],
  },
  {
    tr: 'Bugün erken çıkmam lazım.',
    literal: 'today early leave-my necessary.',
    colloquial: 'I have to leave early today.',
    level: 'A1',
    type: 'statement',
    occ: [[1, 25000, 27900]],
    breakdown: [
      { w: 'Bugün', base: 'bugün', meaning: 'today', parts: '' },
      { w: 'erken', base: 'erken', meaning: 'early', parts: '' },
      { w: 'çıkmam', base: 'çıkmak', meaning: 'my leaving', parts: '-ma action + -m my' },
      { w: 'lazım', base: 'lazım', meaning: 'necessary / have to', parts: '' },
    ],
  },
  {
    tr: 'Yarın kütüphanede buluşalım mı?',
    literal: 'tomorrow library-at meet-let-us question?',
    colloquial: 'Shall we meet at the library tomorrow?',
    level: 'A1',
    type: 'question',
    occ: [[1, 32000, 35100]],
    breakdown: [
      { w: 'Yarın', base: 'yarın', meaning: 'tomorrow', parts: '' },
      { w: 'kütüphanede', base: 'kütüphane', meaning: 'at the library', parts: '-de at' },
      { w: 'buluşalım', base: 'buluşmak', meaning: "let's meet", parts: '-alım let us' },
      { w: 'mı', base: 'mı', meaning: 'question particle', parts: '' },
    ],
  },
  {
    tr: 'Anahtarı masanın üstünde unutmuşum.',
    literal: 'key-the table-of top-its-at forgot-apparently-I.',
    colloquial: 'Apparently I left the key on the table.',
    level: 'A2',
    type: 'statement',
    occ: [[1, 39000, 42400]],
    breakdown: [
      { w: 'Anahtarı', base: 'anahtar', meaning: 'the key (object)', parts: '-ı object' },
      { w: 'masanın', base: 'masa', meaning: 'of the table', parts: '-nın of' },
      { w: 'üstünde', base: 'üst', meaning: 'on top of it', parts: '-ü its + -n- linking sound + -de on' },
      { w: 'unutmuşum', base: 'unutmak', meaning: 'I apparently forgot', parts: '-muş apparently + -um I' },
    ],
  },
  {
    tr: 'Bu gürültüde hiçbir şey duyamıyorum.',
    literal: 'this noise-in nothing hear-cannot-I.',
    colloquial: "I can't hear anything in this noise.",
    level: 'A2',
    type: 'statement',
    occ: [[1, 46000, 49500]],
    breakdown: [
      { w: 'Bu', base: 'bu', meaning: 'this', parts: '' },
      { w: 'gürültüde', base: 'gürültü', meaning: 'in the noise', parts: '-de in' },
      { w: 'hiçbir', base: 'hiçbir', meaning: 'none / any', parts: '' },
      { w: 'şey', base: 'şey', meaning: 'thing', parts: '' },
      { w: 'duyamıyorum', base: 'duymak', meaning: "I can't hear", parts: '-a cannot + -m negative + -ıyor now + -um I' },
    ],
  },
  {
    tr: 'İstersen pencereyi biraz açabilirim.',
    literal: 'want-if-you window-the a-little open-can-I.',
    colloquial: 'If you want, I can open the window a bit.',
    level: 'A2',
    type: 'statement',
    occ: [[1, 53000, 56600]],
    breakdown: [
      { w: 'İstersen', base: 'istemek', meaning: 'if you want', parts: '-er aorist + -se if + -n you' },
      { w: 'pencereyi', base: 'pencere', meaning: 'the window (object)', parts: '-y- linking sound + -i object' },
      { w: 'biraz', base: 'biraz', meaning: 'a little', parts: '' },
      { w: 'açabilirim', base: 'açmak', meaning: 'I can open', parts: '-abil can + -ir aorist + -im I' },
    ],
  },
  {
    tr: 'Yağmur durunca bisikletle parka gideceğiz.',
    literal: 'rain stop-when bicycle-with park-to go-will-we.',
    colloquial: 'When the rain stops, we will ride bikes to the park.',
    level: 'A2',
    type: 'statement',
    occ: [[1, 60000, 64100]],
    breakdown: [
      { w: 'Yağmur', base: 'yağmur', meaning: 'rain', parts: '' },
      { w: 'durunca', base: 'durmak', meaning: 'when it stops', parts: '-unca when' },
      { w: 'bisikletle', base: 'bisiklet', meaning: 'by bicycle', parts: '-le with / by' },
      { w: 'parka', base: 'park', meaning: 'to the park', parts: '-a to' },
      { w: 'gideceğiz', base: 'gitmek', meaning: 'we will go', parts: '-ecek will + -iz we' },
    ],
  },
  {
    tr: 'Geç kalma, treni kaçıracağız!',
    literal: 'late stay-not, train-the miss-will-we!',
    colloquial: "Don't be late, we're going to miss the train!",
    level: 'A1',
    type: 'imperative',
    occ: [[1, 68000, 71200]],
    breakdown: [
      { w: 'Geç', base: 'geç', meaning: 'late', parts: '' },
      { w: 'kalma', base: 'kalmak', meaning: "don't stay / don't be", parts: '-ma not (imperative)' },
      { w: 'treni', base: 'tren', meaning: 'the train (object)', parts: '-i object' },
      { w: 'kaçıracağız', base: 'kaçırmak', meaning: 'we will miss', parts: '-acak will + -ız we' },
    ],
  },
  {
    tr: 'Kahveyi alıp balkona çıkalım.',
    literal: 'coffee-the take-and-then balcony-to go-out-let-us.',
    colloquial: "Let's grab the coffee and go out to the balcony.",
    level: 'A2',
    type: 'imperative',
    occ: [[1, 75000, 78500]],
    breakdown: [
      { w: 'Kahveyi', base: 'kahve', meaning: 'the coffee (object)', parts: '-y- linking sound + -i object' },
      { w: 'alıp', base: 'almak', meaning: 'taking and then', parts: '-ıp and then' },
      { w: 'balkona', base: 'balkon', meaning: 'to the balcony', parts: '-a to' },
      { w: 'çıkalım', base: 'çıkmak', meaning: "let's go out", parts: '-alım let us' },
    ],
  },
  {
    tr: 'Sen ders çalışırken ben akşam yemeğini hazırladım.',
    literal: 'you lesson work-while I evening meal-its-the prepared-I.',
    colloquial: 'While you were studying, I made dinner.',
    level: 'B1',
    type: 'statement',
    occ: [[1, 82000, 86200]],
    breakdown: [
      { w: 'Sen', base: 'sen', meaning: 'you', parts: '' },
      { w: 'ders', base: 'ders', meaning: 'lesson / study', parts: '' },
      { w: 'çalışırken', base: 'çalışmak', meaning: 'while studying', parts: '-ır aorist + -ken while' },
      { w: 'ben', base: 'ben', meaning: 'I', parts: '' },
      { w: 'akşam', base: 'akşam', meaning: 'evening', parts: '' },
      { w: 'yemeğini', base: 'yemek', meaning: 'the meal (object)', parts: '-i its + -n- linking sound + -i object' },
      { w: 'hazırladım', base: 'hazırlamak', meaning: 'I prepared', parts: '-dı past + -m I' },
    ],
  },
  {
    tr: 'Türkçeyi daha rahat konuşmak için her gün okuyorum.',
    literal: 'Turkish-the more comfortable speak-to for every day read-I.',
    colloquial: 'I read every day in order to speak Turkish more comfortably.',
    level: 'B1',
    type: 'statement',
    occ: [[2, 14000, 18500]],
    breakdown: [
      { w: 'Türkçeyi', base: 'Türkçe', meaning: 'Turkish (object)', parts: '-y- linking sound + -i object' },
      { w: 'daha', base: 'daha', meaning: 'more', parts: '' },
      { w: 'rahat', base: 'rahat', meaning: 'comfortably', parts: '' },
      { w: 'konuşmak', base: 'konuşmak', meaning: 'to speak', parts: '' },
      { w: 'için', base: 'için', meaning: 'in order to / for', parts: '' },
      { w: 'her', base: 'her', meaning: 'every', parts: '' },
      { w: 'gün', base: 'gün', meaning: 'day', parts: '' },
      { w: 'okuyorum', base: 'okumak', meaning: 'I read / am reading', parts: '-yor now + -um I' },
    ],
  },
  {
    tr: 'Bize gönderdiğin tarif gerçekten harikaydı!',
    literal: 'us-to sent-you-that recipe really wonderful-was!',
    colloquial: 'The recipe you sent us was really wonderful!',
    level: 'B1',
    type: 'exclamation',
    occ: [[2, 23000, 27000]],
    breakdown: [
      { w: 'Bize', base: 'biz', meaning: 'to us', parts: '-e to' },
      { w: 'gönderdiğin', base: 'göndermek', meaning: 'that you sent', parts: '-dik that + -in your' },
      { w: 'tarif', base: 'tarif', meaning: 'recipe', parts: '' },
      { w: 'gerçekten', base: 'gerçek', meaning: 'really / truly', parts: '-ten from / truly' },
      { w: 'harikaydı', base: 'harika', meaning: 'was wonderful', parts: '-y- linking sound + -dı past' },
    ],
  },
  {
    tr: 'Kapıda bekleyen kurye paketi teslim etti.',
    literal: 'door-at waiting-who courier parcel-the delivered-he.',
    colloquial: 'The courier waiting at the door delivered the parcel.',
    level: 'B1',
    type: 'statement',
    occ: [[2, 31000, 35200]],
    breakdown: [
      { w: 'Kapıda', base: 'kapı', meaning: 'at the door', parts: '-da at' },
      { w: 'bekleyen', base: 'beklemek', meaning: 'who is waiting', parts: '-y- linking sound + -en who / that' },
      { w: 'kurye', base: 'kurye', meaning: 'courier', parts: '' },
      { w: 'paketi', base: 'paket', meaning: 'the parcel (object)', parts: '-i object' },
      { w: 'teslim', base: 'teslim', meaning: 'handover / delivery', parts: '' },
      { w: 'etti', base: 'etmek', meaning: 'made / did', parts: '-ti past' },
    ],
  },
  {
    tr: 'Hava soğuk olduğu için dışarı çıkmadım.',
    literal: 'weather cold being-its because outside go-out-not-I.',
    colloquial: "Because the weather was cold, I didn't go outside.",
    level: 'B1',
    type: 'statement',
    occ: [[2, 40000, 44100]],
    breakdown: [
      { w: 'Hava', base: 'hava', meaning: 'weather', parts: '' },
      { w: 'soğuk', base: 'soğuk', meaning: 'cold', parts: '' },
      { w: 'olduğu', base: 'olmak', meaning: 'its being / that it is', parts: '-duk that + -u its' },
      { w: 'için', base: 'için', meaning: 'because / for', parts: '' },
      { w: 'dışarı', base: 'dışarı', meaning: 'outside', parts: '' },
      { w: 'çıkmadım', base: 'çıkmak', meaning: "I didn't go out", parts: '-ma not + -dı past + -m I' },
    ],
  },
  {
    tr: 'Vaktin kalırsa müzeyi de mutlaka gezmelisin.',
    literal: 'time-your remains-if museum-the also definitely visit-must-you.',
    colloquial: 'If you have time left, you should definitely visit the museum as well.',
    level: 'B2',
    type: 'statement',
    occ: [[2, 49000, 54000]],
    breakdown: [
      { w: 'Vaktin', base: 'vakit', meaning: 'your time', parts: '-in your' },
      { w: 'kalırsa', base: 'kalmak', meaning: 'if it remains', parts: '-ır aorist + -sa if' },
      { w: 'müzeyi', base: 'müze', meaning: 'the museum (object)', parts: '-y- linking sound + -i object' },
      { w: 'de', base: 'de', meaning: 'also / too', parts: '' },
      { w: 'mutlaka', base: 'mutlaka', meaning: 'definitely', parts: '' },
      { w: 'gezmelisin', base: 'gezmek', meaning: 'you must visit', parts: '-meli must + -sin you' },
    ],
  },
  {
    tr: 'Sabırlı olursan bütün ayrıntılar zamanla yerine oturur.',
    literal: 'patient become-if-you all details time-with place-its-to settle.',
    colloquial: 'If you are patient, all the details fall into place over time.',
    level: 'B2',
    type: 'statement',
    occ: [[2, 58000, 64000]],
    breakdown: [
      { w: 'Sabırlı', base: 'sabırlı', meaning: 'patient', parts: '' },
      { w: 'olursan', base: 'olmak', meaning: 'if you are', parts: '-ur aorist + -sa if + -n you' },
      { w: 'bütün', base: 'bütün', meaning: 'all', parts: '' },
      { w: 'ayrıntılar', base: 'ayrıntı', meaning: 'details', parts: '-lar plural' },
      { w: 'zamanla', base: 'zaman', meaning: 'over time', parts: '-la with' },
      { w: 'yerine', base: 'yer', meaning: 'into its place', parts: '-i its + -n- linking sound + -e to' },
      { w: 'oturur', base: 'oturmak', meaning: 'settles / fits', parts: '-ur aorist' },
    ],
  },
];

export async function applyMigrations(db: D1Database, migrationsDir = 'migrations'): Promise<void> {
  const existing = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sentences'").first();
  if (existing) return;
  for (const f of readdirSync(migrationsDir).filter(x => x.endsWith('.sql')).sort()) {
    const sql = readFileSync(join(migrationsDir, f), 'utf8').replace(/--.*$/gm, '').replace(/\s*\n\s*/g, ' ');
    await db.exec(sql);
  }
}

export async function seedDemoDatabase(db: D1Database): Promise<{ cards: number; tags: number; lemmas: number; episodeLines: number }> {
  await db.batch([
    db.prepare('DELETE FROM reviews'),
    db.prepare('DELETE FROM known_lemmas'),
    db.prepare('DELETE FROM sentence_tags'),
    db.prepare('DELETE FROM sentence_vocab'),
    db.prepare('DELETE FROM lemma_freq'),
    db.prepare('DELETE FROM episode_lines'),
    db.prepare('DELETE FROM sentences'),
    db.prepare('DELETE FROM card_index'),
    db.prepare('DELETE FROM card_counts'),
    db.prepare('DELETE FROM meta'),
  ]);

  const epCounts = new Map<number, number>();
  const levelCounts: Record<string, number> = {};
  const typeCounts: Record<string, number> = {};
  const tagCounts: Record<string, number> = Object.fromEntries(GRAMMAR_TAG_IDS.map(id => [id, 0]));
  const docCount = new Map<string, number>();

  const preparedRows: {
    id: number;
    spec: DemoCardSpec;
    wordsCount: number;
    eps: number[];
    lemmas: string[];
    tags: ReturnType<typeof detectGrammarTags>;
  }[] = [];

  for (const spec of DEMO_CARDS) {
    const tokens = splitWords(spec.tr);
    if (tokens.length !== spec.breakdown.length) {
      throw new Error(`Demo card word mismatch for "${spec.tr}": ${tokens.length} != ${spec.breakdown.length}`);
    }
    const id = await sentenceId(sentenceKey(spec.tr));
    const eps = [...new Set(spec.occ.map(o => o[0]))].sort((a, b) => a - b);
    for (const [ep] of spec.occ) epCounts.set(ep, (epCounts.get(ep) ?? 0) + 1);
    levelCounts[spec.level] = (levelCounts[spec.level] ?? 0) + 1;
    typeCounts[spec.type] = (typeCounts[spec.type] ?? 0) + 1;

    const tags = detectGrammarTags(spec.tr, spec.breakdown);
    for (const tag of tags) tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;

    const lemmas = extractLemmas(spec.breakdown);
    for (const l of lemmas) docCount.set(l, (docCount.get(l) ?? 0) + 1);

    preparedRows.push({ id, spec, wordsCount: tokens.length, eps, lemmas, tags });
  }

  const rankedLemmas = [...docCount.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([lemma, count], idx) => ({ lemma, rank: idx + 1, count }));
  const rankMap = new Map(rankedLemmas.map(r => [r.lemma, r.rank]));

  const stmts: D1PreparedStatement[] = [];
  for (const row of preparedRows) {
    const lenBucket = (row.wordsCount > 4 ? 1 : 0) + (row.wordsCount > 9 ? 1 : 0);
    const minEp = row.eps[0];
    stmts.push(
      db.prepare(
        'INSERT INTO sentences (id, tr, literal, colloquial, level, type, words, n_occ, eps, occ, breakdown) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      ).bind(
        row.id,
        row.spec.tr,
        row.spec.literal,
        row.spec.colloquial,
        row.spec.level,
        row.spec.type,
        row.wordsCount,
        row.spec.occ.length,
        JSON.stringify(row.eps),
        JSON.stringify(row.spec.occ),
        JSON.stringify(row.spec.breakdown),
      ),
    );
    for (const tag of row.tags) {
      stmts.push(
        db.prepare('INSERT INTO sentence_tags (tag, id, level, type, len, min_ep) VALUES (?,?,?,?,?,?)')
          .bind(tag, row.id, row.spec.level, row.spec.type, lenBucket, minEp),
      );
    }
    const ranks = row.lemmas.map(l => rankMap.get(l) ?? 999999);
    const maxRank = ranks.length ? Math.max(...ranks) : 999999;
    const freqScore = ranks.length ? Math.round(ranks.reduce((a, b) => a + b, 0) / ranks.length) : 999999;
    stmts.push(
      db.prepare('INSERT INTO sentence_vocab (id, lemmas, lemma_count, max_rank, freq_score) VALUES (?,?,?,?,?)')
        .bind(row.id, JSON.stringify(row.lemmas), row.lemmas.length, maxRank, freqScore),
    );
    for (const [ep, startMs, endMs] of row.spec.occ) {
      stmts.push(
        db.prepare('INSERT INTO episode_lines (ep, start_ms, end_ms, id) VALUES (?,?,?,?)')
          .bind(ep, startMs, endMs, row.id),
      );
    }
  }

  for (const r of rankedLemmas) {
    stmts.push(db.prepare('INSERT INTO lemma_freq (lemma, rank, doc_count) VALUES (?,?,?)').bind(r.lemma, r.rank, r.count));
  }

  const episodesMeta = [...epCounts.entries()].sort((a, b) => a[0] - b[0]);
  const metaPairs: [string, unknown][] = [
    ['episodes', episodesMeta],
    ['levels', levelCounts],
    ['types', typeCounts],
    ['tags', tagCounts],
    ['total', preparedRows.length],
    ['updated', new Date().toISOString()],
  ];
  for (const [k, v] of metaPairs) {
    stmts.push(db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').bind(k, JSON.stringify(v)));
  }

  await db.batch(stmts);
  const tagRowCount = preparedRows.reduce((n, r) => n + r.tags.length, 0);
  const epLineCount = preparedRows.reduce((n, r) => n + r.spec.occ.length, 0);
  return { cards: preparedRows.length, tags: tagRowCount, lemmas: rankedLemmas.length, episodeLines: epLineCount };
}

function readWranglerDatabaseId(): string {
  const path = existsSync('wrangler.jsonc') ? 'wrangler.jsonc' : 'wrangler.example.jsonc';
  const raw = readFileSync(path, 'utf8');
  const m = raw.match(/"database_id"\s*:\s*"([^"]+)"/);
  return m?.[1] ?? '00000000-0000-0000-0000-000000000000';
}

async function main() {
  const persistIdx = process.argv.indexOf('--persist-to');
  const persistRoot = persistIdx > 0 ? process.argv[persistIdx + 1] : '.wrangler/state';
  const d1Persist = join(persistRoot, 'v3', 'd1');
  const mf = new Miniflare({
    modules: true,
    script: 'export default {fetch(){return new Response("")}}',
    compatibilityDate: '2026-07-30',
    d1Databases: { DB: readWranglerDatabaseId() },
    d1Persist,
  });
  try {
    const db = (await mf.getD1Database('DB')) as unknown as D1Database;
    await applyMigrations(db);
    const summary = await seedDemoDatabase(db);
    console.log(`Seeded demo D1 at ${d1Persist}:`, JSON.stringify(summary));
  } finally {
    await mf.dispose();
  }
}

if (import.meta.main) {
  await main();
}
