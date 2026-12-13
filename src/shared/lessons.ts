// Concise plain-English Turkish grammar micro-lessons paired with each grammar tag.
import type { GrammarTagId } from './grammar';

export type LessonExample = { tr: string; mark: string; en: string; why: string };
export type LessonTable = { headers: string[]; rows: string[][] };

export type Lesson = {
  tag: GrammarTagId;
  title: string;
  ending: string;
  summary: string;
  rule: string[];
  watchFor?: string[];
  table?: LessonTable;
  examples: LessonExample[];
};

export const LESSONS: Record<GrammarTagId, Lesson> = {
  'not-me': {
    tag: 'not-me',
    title: 'Making a verb negative: -me / -ma / -mez / -maz',
    ending: '-me / -ma / -mez / -maz',
    summary: 'Turns a verb negative ("not", "don’t", "didn’t", or "won’t").',
    rule: [
      'Slip -me or -ma right after the verb stem to say "not": gitmedim (I didn’t go), bilmiyorum (I don’t know), yapmayın (don’t do it). Before -yor, the vowel narrows to -mı / -mi / -mu / -mü.',
      'In the general tense ("won’t / doesn’t / never"), negative verbs use -mez or -maz for he, she, it, or they (olmaz = won’t happen, yapmaz = he won’t do it), and -mem / -mam for "I" (bilmem = I don’t know).',
    ],
    watchFor: [
      'Compare plain "won’t / not" (-me / -mez / -maz) with "can’t" (-eme / -emez / -amaz): yapmaz means "he won’t do it", while yapamaz has one extra vowel before m and means "he can’t do it".',
    ],
    table: {
      headers: ['Positive', 'Plain negative', '"Can’t"'],
      rows: [
        ['yapar (does)', 'yapmaz (won’t do)', 'yapamaz (can’t do)'],
        ['olur (happens)', 'olmaz (won’t do)', 'olamaz (can’t be)'],
        ['gidiyorum (I’m going)', 'gitmiyorum (I’m not going)', 'gidemiyorum (I can’t go)'],
      ],
    },
    examples: [
      { tr: 'Olmaz olmaz, bunu yapmaz, yapamaz.', mark: 'yapmaz', en: 'No, no. He won’t do this. He can’t.', why: 'yap + -maz is plain negative ("won’t do it"), while yap + -a + -maz adds ability ("can’t do it").' },
      { tr: 'Hiçbir yere gitmedim.', mark: 'gitmedim', en: 'I didn’t go anywhere.', why: 'git- + -me + -di + -m puts "not" straight before the past ending.' },
      { tr: 'Ben böyle bir şey istemem.', mark: 'istemem', en: 'I don’t want anything like that.', why: 'iste- + -me + -m marks "I won’t / don’t want".' },
    ],
  },

  'present-iyor': {
    tag: 'present-iyor',
    title: 'Happening now or usually: -iyor / -ıyor',
    ending: '-iyor / -ıyor / -uyor / -üyor',
    summary: 'Shows an action happening right now, or something someone does regularly.',
    rule: [
      'Spot -iyor, -ıyor, -uyor, or -üyor near the middle of a verb to read present continuous ("is doing") or everyday habits ("usually does").',
      'The person ending follows right after it: geliyorum (I am coming), biliyorsun (you know), bekliyorlar (they are waiting).',
    ],
    watchFor: [
      'Stems ending in -e or -a swap that vowel when -yor attaches: bekle- becomes bekliyor ("waiting"), söyle- becomes söylüyor ("saying").',
    ],
    examples: [
      { tr: 'Şimdi eve gidiyorum.', mark: 'gidiyorum', en: 'I’m going home right now.', why: 'git- + -iyor + -um marks "I am going" (t softens to d before a vowel).' },
      { tr: 'Sen ne diyorsun?', mark: 'diyorsun', en: 'What are you saying?', why: 'de- + -yor + -sun means "you are saying".' },
      { tr: 'Seni burada bekliyor.', mark: 'bekliyor', en: 'He is waiting for you here.', why: 'bekle- + -iyor with no extra person ending means "he / she is waiting".' },
    ],
  },

  'past-di': {
    tag: 'past-di',
    title: 'Finished past events: -di / -dı / -ti / -tı',
    ending: '-di / -dı / -ti / -tı',
    summary: 'Marks a completed past event that the speaker directly knows happened.',
    rule: [
      'Look for -di, -dı, -du, -dü (or -ti, -tı, -tu, -tü after voiceless consonants like t, k, p, s, ş) to spot a completed past action: geldi (came), bitti (finished), unuttu (forgot).',
      'Person endings attach cleanly on the end: -m (I), -n (you), nothing (he/she/it), -k (we), -niz (you all), -ler (they).',
    ],
    watchFor: [
      'Do not confuse geldik ("we came", ending in -k) with geldiği ("that he came", which has -dik + possessive). Context tells them apart right away.',
    ],
    examples: [
      { tr: 'Sonunda eve geldik.', mark: 'geldik', en: 'We finally came home.', why: 'gel- + -di + -k means "we came".' },
      { tr: 'Anahtarları masada bıraktım.', mark: 'bıraktım', en: 'I left the keys on the table.', why: 'bırak- + -tı + -m uses t after k and means "I left".' },
      { tr: 'Dün bütün gün yağmur yağdı.', mark: 'yağdı', en: 'It rained all day yesterday.', why: 'yağ- + -dı marks a finished past event.' },
    ],
  },

  'future-ecek': {
    tag: 'future-ecek',
    title: 'Future plans and predictions: -ecek / -acak',
    ending: '-ecek / -acak',
    summary: 'Means "will…" or "going to…".',
    rule: [
      'Look for -ecek or -acak on a verb to spot future tense ("will"): gelecek (will come), olacak (will happen). After a vowel, Turkish slips in a y: söyleyeceğim (I will say).',
      'When a vowel ending follows (-im for "I", -iz for "we"), the final k softens to ğ: yapacağım ("I will do it"), göreceğiz ("we will see").',
    ],
    watchFor: [
      'In fast speech, -acağım and -eceğim often sound like "yapıcam" or "gelicem", while the subtitles keep the full spelling.',
    ],
    examples: [
      { tr: 'Yarın yine geleceğim.', mark: 'geleceğim', en: 'I’ll come again tomorrow.', why: 'gel- + -ecek + -im marks "I will come" (k softens to ğ).' },
      { tr: 'Bakalım ne olacak.', mark: 'olacak', en: 'Let’s see what will happen.', why: 'ol- + -acak means "will happen".' },
      { tr: 'Sana her şeyi anlatacağız.', mark: 'anlatacağız', en: 'We will tell you everything.', why: 'anlat- + -acak + -ız means "we will tell".' },
    ],
  },

  'question-mi': {
    tag: 'question-mi',
    title: 'Yes/no questions: mi / mı / mu / mü',
    ending: 'mi / mı / mu / mü',
    summary: 'Turns a statement into a yes/no question right after the word you are asking about.',
    rule: [
      'Unlike English, Turkish keeps word order intact and places a separate question word (mi, mı, mu, or mü) right after the part being questioned: Geliyor musun? ("Are you coming?"), Burası mı? ("Here?").',
      'Person endings attach to the question word itself rather than the verb: misin ("are you"), miyim ("am I"), misiniz ("are you all").',
    ],
    watchFor: [
      'Put mi after a noun or adjective to ask specifically about that word: Sen mi geldin? asks "Was it YOU who came?" rather than "Did you come?".',
    ],
    examples: [
      { tr: 'Beni duyabiliyor musun?', mark: 'musun', en: 'Can you hear me?', why: 'mu + -sun turns "you can hear me" into a direct yes/no question.' },
      { tr: 'Kahve ister misiniz?', mark: 'misiniz', en: 'Would you like coffee?', why: 'mi + -siniz asks politely ("would you all like…").' },
      { tr: 'Sen ciddi misin?', mark: 'misin', en: 'Are you serious?', why: 'mi + -sin attaches straight after the adjective "serious".' },
    ],
  },

  'object-i': {
    tag: 'object-i',
    title: 'Who gets acted on: -i / -ı / -u / -ü',
    ending: '-i / -ı / -u / -ü',
    summary: 'Marks the specific person or thing being acted on ("the", me, him, them).',
    rule: [
      'When a noun or pronoun ends in -ı, -i, -u, or -ü, it is the specific thing the verb acts on. Think "the money" instead of "some money", or "me / him / them".',
      'After a vowel, Turkish slips in a y to keep the vowels apart (para → parayı, kapı → kapıyı). O, bu, and şu add an n instead (onu, bunu, şunu).',
    ],
    watchFor: [
      'On a word right after an owner in -ın / -in, an -ı / -i ending means "his, her, or its" rather than "the" (Leyla’nın arkadaşı = Leyla’s friend).',
      'In speech, people often place the object after the verb instead of at the start (Bırakın beni!).',
    ],
    table: {
      headers: ['Word', 'Object form', 'Meaning'],
      rows: [
        ['ben (I)', 'beni', 'me'],
        ['sen (you)', 'seni', 'you'],
        ['o (he, she, it)', 'onu', 'him, her, it'],
        ['bu / şu', 'bunu / şunu', 'this / that'],
        ['biz / siz / onlar', 'bizi / sizi / onları', 'us / you / them'],
      ],
    },
    examples: [
      { tr: 'Parayı alayım.', mark: 'Parayı', en: 'Let me take the money.', why: 'para + y + ı points to the specific money they already know about.' },
      { tr: 'Onları verdim ya.', mark: 'Onları', en: 'I gave them away, you know.', why: 'onlar + ı marks "them" as the thing being given.' },
      { tr: 'Kapıyı açar mısın?', mark: 'Kapıyı', en: 'Could you open the door?', why: 'kapı + y + ı marks "the door" as the object of open.' },
    ],
  },

  'to-e': {
    tag: 'to-e',
    title: 'Direction and recipient: -e / -a',
    ending: '-e / -a',
    summary: 'Means "to", "toward", "into", or who receives an action.',
    rule: [
      'A noun or pronoun ending in -a or -e means "to", "toward", or "into": eve (to the house), masaya (onto the table), bana (to me). After a vowel, a y joins in (bura → buraya).',
      'A few everyday verbs take -e where English uses "at" or no preposition at all, especially bakmak (look at) and sormak (ask). Read the -e as "at" or simply drop it in English.',
    ],
    watchFor: [
      'Ben and sen change their stem vowel before -a: bana (to me) and sana (to you).',
      'Look at the last vowel: -ı / -i marks the object acted on (seni = you), while -a / -e marks direction or recipient (sana = to you).',
    ],
    table: {
      headers: ['Word', 'To form', 'Meaning'],
      rows: [
        ['ben / sen', 'bana / sana', 'to me / to you'],
        ['o / bu', 'ona / buna', 'to him, her / to this'],
        ['biz / siz / onlar', 'bize / size / onlara', 'to us / to you / to them'],
        ['nere / bura', 'nereye / buraya', 'where to / to here'],
      ],
    },
    examples: [
      { tr: 'Bana bak.', mark: 'Bana', en: 'Look at me.', why: 'ban- + -a literally means "to me"; bak- takes -e for "look at".' },
      { tr: 'Eve gidiyorum.', mark: 'Eve', en: 'I am going home.', why: 'ev + -e means "to home".' },
      { tr: 'Hiç ona sordun mu?', mark: 'ona', en: 'Did you ever ask him?', why: 'on- + -a marks who is being asked.' },
    ],
  },

  'in-de': {
    tag: 'in-de',
    title: 'Place and time: -de / -da',
    ending: '-de / -da / -te / -ta',
    summary: 'Means "in", "at", or "on" (attached to the word).',
    rule: [
      'Attached right onto the end of a word, -da, -de, -ta, or -te means "in", "at", or "on": evde (at home), işte (at work), okulda (at school).',
      'After hard consonants (f, s, t, k, ç, ş, h, p), the d turns into t (park + ta = parkta).',
    ],
    watchFor: [
      'Written as a separate word with a space, da or de means "too", "also", or "and" (ben de = me too). Attached to the word, it means "in / at / on" (bende = on me / I have it).',
    ],
    examples: [
      { tr: 'Evde kimse yok.', mark: 'Evde', en: 'There is nobody at home.', why: 'ev + -de means "at home".' },
      { tr: 'Masada anahtar var.', mark: 'Masada', en: 'There is a key on the table.', why: 'masa + -da means "on the table".' },
      { tr: 'Saat üçte gelirim.', mark: 'üçte', en: 'I will come at three o’clock.', why: 'üç + -te uses t after ç to mean "at three".' },
    ],
  },

  'from-den': {
    tag: 'from-den',
    title: 'Starting point and cause: -den / -dan',
    ending: '-den / -dan / -ten / -tan',
    summary: 'Means "from", "out of", "because of", or "than".',
    rule: [
      'Adding -dan, -den, -tan, or -ten marks where something comes from: evden (from home), buradan (from here).',
      'It also marks cause ("because of": ondan = because of that) and comparisons ("than": benden büyük = older than me).',
    ],
    watchFor: [
      'Paired with sonra ("after") or önce ("before"), -den simply links the phrase: işten sonra (after work), bundan önce (before this).',
    ],
    examples: [
      { tr: 'Nereden geliyorsun?', mark: 'Nereden', en: 'Where are you coming from?', why: 'nere + -den means "from where".' },
      { tr: 'O yüzden evden çıktım.', mark: 'evden', en: 'That is why I left home.', why: 'ev + -den means "from the house / out of the house".' },
      { tr: 'Benden ne istiyorsun?', mark: 'Benden', en: 'What do you want from me?', why: 'ben + -den means "from me".' },
    ],
  },

  'let-me-eyim': {
    tag: 'let-me-eyim',
    title: 'Offers and decisions: -eyim / -elim',
    ending: '-ayım / -eyim / -alım / -elim',
    summary: 'Means "let me…", "let’s…", or with mi, "shall I / shall we…?".',
    rule: [
      'Attach -ayım or -eyim straight to a verb stem when a speaker decides or offers to do something: "let me…", "I had better…", or "I’ll… then".',
      'Attach -alım or -elim for "let’s…". Add mi after either ending to turn it into an offer: "shall I…?" or "shall we…?".',
    ],
    watchFor: [
      'Check whether the stem is a verb or a noun. Evdeyim (ev + de + yim) means "I am at home", whereas gideyim (git + eyim) means "let me go".',
      'With a question word like ne, it reads as "What should I…?": Ne yapayım? ("What should I do?").',
    ],
    table: {
      headers: ['Form', 'Meaning', 'Example'],
      rows: [
        ['verb + ayım / eyim', 'let me…, I’d better…', 'kalkayım (I’d better get up)'],
        ['verb + alım / elim', 'let’s…', 'gidelim (let’s go)'],
        ['… + mı / mi?', 'shall I…? / shall we…?', 'çay vereyim mi? (shall I pour tea?)'],
      ],
    },
    examples: [
      { tr: 'Ben o zaman kalkayım.', mark: 'kalkayım', en: 'I had better get going then.', why: 'kalk- + -ayım is the speaker deciding to get up and leave.' },
      { tr: 'Pikniğe gidelim mi?', mark: 'gidelim mi', en: 'Shall we go on a picnic?', why: 'git- + -elim + mi asks "shall we go?".' },
      { tr: 'Dur, sana yardım edeyim.', mark: 'edeyim', en: 'Wait, let me help you.', why: 'et- softens to ed- before -eyim for "let me help".' },
    ],
  },

  'can-ebil': {
    tag: 'can-ebil',
    title: 'Ability and possibility: -ebil / -abil',
    ending: '-abil / -ebil',
    summary: 'Means "can", "could", or "might".',
    rule: [
      'When you see -abil or -ebil tucked right between a verb stem and a tense ending, it adds "can" or "might": yapabilir (he can do it), gelebilirim (I might come).',
      'Before a vowel, a verb ending in a vowel adds y first: okuyabilir (can read), başlayabiliriz (we can start).',
    ],
    watchFor: [
      'The -bil piece disappears completely when the verb turns negative ("can’t"). See the -eme lesson for the negative form.',
    ],
    examples: [
      { tr: 'Buraya oturabilir miyim?', mark: 'oturabilir', en: 'Can I sit here?', why: 'otur- + -abil + -ir turns "sit" into "can sit".' },
      { tr: 'Yarın yağmur yağabilir.', mark: 'yağabilir', en: 'It might rain tomorrow.', why: 'yağ- + -abil + -ir expresses possibility ("might rain").' },
      { tr: 'Bunu halledebiliriz.', mark: 'halledebiliriz', en: 'We can handle this.', why: 'hallet- + -ebil + -ir + -iz means "we can handle".' },
    ],
  },

  'cant-eme': {
    tag: 'cant-eme',
    title: 'Spotting "can’t" vs. plain "not": -e-me / -a-ma',
    ending: '-a / -e + me',
    summary: 'One extra vowel (a/e or ya/ye) before -me turns "not" into "can’t".',
    rule: [
      'Because -bil drops in negatives, Turkish marks "can’t" with a single extra a or e right before the negative -me/-ma (or -mez/-maz). After a vowel, that extra letter becomes ya or ye.',
      'Compare gitmiyorum ("I am not going") with gidemiyorum ("I can’t go"). That single vowel between the verb and m is the only visual difference.',
    ],
    watchFor: [
      'Look right before m: anlamadım = "I didn’t understand" (plain not), while anlayamadım = "I couldn’t understand" (extra ya = can’t).',
      'With general tense -mez/-maz: gelmez = "won’t come", while gelemez = "can’t come".',
    ],
    table: {
      headers: ['Plain "not"', 'Meaning', '"Can’t"', 'Meaning'],
      rows: [
        ['gitmiyorum', 'I am not going', 'gidemiyorum', 'I can’t go'],
        ['bulmadık', 'we didn’t find', 'bulamadık', 'we couldn’t find'],
        ['gelmez', 'won’t come', 'gelemez', 'can’t come'],
      ],
    },
    examples: [
      { tr: 'Hiç kimse hiçbir yere gidemez.', mark: 'gidemez', en: 'Nobody can go anywhere.', why: 'git- + -e + -mez has the extra e before m, so it means "can’t go".' },
      { tr: 'Kusura bakma, anlayamadım.', mark: 'anlayamadım', en: 'Sorry, I couldn’t understand.', why: 'anla- + -ya + -ma + -dı + -m has -ya- before m for "couldn’t".' },
      { tr: 'Bu kadar yükü kaldıramam.', mark: 'kaldıramam', en: 'I can’t lift this much weight.', why: 'kaldır- + -a + -ma + -m marks inability ("I can’t").' },
    ],
  },

  'have-to-lazim': {
    tag: 'have-to-lazim',
    title: 'Having to do something: -mem lazım / gerek',
    ending: '-ma / -me + lazım / gerek',
    summary: 'Verb + -ma/-me + person ending followed by lazım, gerek, or gerekiyor means "have to".',
    rule: [
      'Split the phrase into two halves: first a verb turned into a noun with -ma/-me plus a person ending (gitmem = my going, gitmen = your going), then lazım, gerek, or gerekiyor ("necessary").',
      'Read them together as who has to do what: gitmem lazım = "I have to go", gitmemiz gerekiyor = "we need to go".',
    ],
    watchFor: [
      'Without lazım or gerek after it, gitmem is just an ordinary negative verb ("I won’t go"). Finish reading the phrase before translating.',
      'To say "mustn’t", Turkish stacks two -me pieces: dememen lazım (de + me + me + n = you mustn’t say).',
    ],
    table: {
      headers: ['Ending', 'Who', 'Example'],
      rows: [
        ['-mam / -mem', 'I', 'gitmem lazım (I have to go)'],
        ['-man / -men', 'you', 'bakman lazım (you have to look)'],
        ['-ması / -mesi', 'he, she, it', 'olması lazım (it has to happen)'],
        ['-mamız / -memiz', 'we', 'bulmamız gerek (we need to find)'],
      ],
    },
    examples: [
      { tr: 'Bir şey söylemem lazım.', mark: 'söylemem lazım', en: 'I have to say something.', why: 'söyle + me + m ("my saying") + lazım ("needed") = I have to say.' },
      { tr: 'Hadi gitmemiz gerek.', mark: 'gitmemiz gerek', en: 'Come on, we need to go.', why: 'git + me + miz ("our going") + gerek = we need to go.' },
      { tr: 'Bunu kimseye dememen lazım.', mark: 'dememen lazım', en: 'You mustn’t tell this to anyone.', why: 'The first -me makes "not say" and -men + lazım makes "you have to not say".' },
    ],
  },

  'reported-mis': {
    tag: 'reported-mis',
    title: 'Secondhand past and realization: -miş / -mış',
    ending: '-mış / -miş / -muş / -müş',
    summary: 'Shows you heard it, inferred it, or just realized it ("apparently", "it turns out").',
    rule: [
      'Whereas -di reports something you saw yourself, -mış, -miş, -muş, or -müş signals something you heard from someone else, deduced from clues, or just noticed in surprise.',
      'It attaches to verbs (gelmiş = apparently he came) and also to nouns or adjectives (evdeymiş = apparently he is at home, güzelmiş = turns out it is nice).',
    ],
    watchFor: [
      'In stories and summaries, -miş often translates simply as past or present perfect ("he sold it", "you have gone mad") with an implied "turns out".',
    ],
    examples: [
      { tr: 'Siz çıldırmışsınız.', mark: 'çıldırmışsınız', en: 'You have clearly gone mad.', why: 'çıldır- + -mış + -sınız reacts to newly noticed evidence.' },
      { tr: 'Anahtarı evde unutmuşum.', mark: 'unutmuşum', en: 'Turns out I left the key at home.', why: 'unut- + -muş + -um marks something the speaker just realized.' },
      { tr: 'Diğer altı problem neymiş?', mark: 'neymiş', en: 'What are the other six problems, supposedly?', why: 'ne + y + -miş attaches to a question word for secondhand info.' },
    ],
  },

  'clause-dik': {
    tag: 'clause-dik',
    title: 'Embedded clauses: -dik / -dık',
    ending: '-dık / -dik / -duk / -dük',
    summary: 'Turns a whole verb phrase into "what…", "that…", or "the one I/you…".',
    rule: [
      'When a verb takes -dık, -dik, -duk, or -dük (or -tık/-tik after hard letters) plus a person ending, it stops being the main verb and turns into a chunk meaning "what I did", "that he came", or "the thing we saw".',
      'The final k almost always softens to ğ before a vowel: anladığım (anla + dığ + ım = what I understand), geldiğin (gel + diğ + in = that you came).',
    ],
    watchFor: [
      'Do not confuse this with plain past -di + -k ("we did"), as in geldik ("we came"). The clause ending is followed by a person or case ending like -ım, -ın, -ı, -ımız, or -ından.',
    ],
    examples: [
      { tr: 'Anladığım kadarıyla haklısın.', mark: 'Anladığım', en: 'As far as I understand, you are right.', why: 'anla + dığ + ım turns the verb into "what I understand".' },
      { tr: 'Geldiğin için teşekkürler.', mark: 'Geldiğin', en: 'Thanks for coming.', why: 'gel + diğ + in ("your coming") pairs with için ("for").' },
      { tr: 'Ne dediğini duymadım.', mark: 'dediğini', en: 'I didn’t hear what he said.', why: 'de + diğ + i ("what he said") + -ni (object) plugs into duymadım.' },
    ],
  },

  'participle-en': {
    tag: 'participle-en',
    title: 'Describing who or what acts: -en / -an',
    ending: '-an / -en',
    summary: 'Turns a verb into "the one who…", "that…", or "-ing" before a noun.',
    rule: [
      'Add -an or -en (or -yan/-yen after a vowel) to a verb to turn it into a label for whoever does the action: gelen (the one coming / who came), bilen (someone who knows).',
      'Right before a noun, it acts like an English "who / that" clause: bekleyen adam (the man who is waiting). On its own, it means "the one who…".',
    ],
    watchFor: [
      'Because Turkish puts descriptions in front of the noun, read from the -en verb forward to the noun it points to.',
    ],
    examples: [
      { tr: 'Bunu bilen var mı?', mark: 'bilen', en: 'Is there anyone who knows this?', why: 'bil- + -en means "one who knows".' },
      { tr: 'Kapıda bekleyen adam gitti.', mark: 'bekleyen', en: 'The man waiting at the door left.', why: 'bekle + y + -en describes adam ("the man who was waiting").' },
      { tr: 'Gelen gideni aratır.', mark: 'Gelen', en: 'The newcomer makes you miss the one who left.', why: 'gel- + -en ("the one coming") and git- + -en + -i ("the one leaving") act like nouns.' },
    ],
  },

  'when-ince': {
    tag: 'when-ince',
    title: 'One thing triggering another: -ince / -ınca',
    ending: '-ınca / -ince / -unca / -ünce',
    summary: 'Means "when" or "as soon as" something happens.',
    rule: [
      'Attach -ınca, -ince, -unca, or -ünce (with y after a vowel) to a verb to mean "when…" or "once…": gelince (when you arrive), duyunca (when he heard).',
      'Unlike -ken ("while" in progress), -ince marks a completed trigger right before the next event happens.',
    ],
    examples: [
      { tr: 'Gelince haber ver.', mark: 'Gelince', en: 'Let me know when you get here.', why: 'gel- + -ince sets the trigger ("when you arrive").' },
      { tr: 'Bunu duyunca çok şaşırdı.', mark: 'duyunca', en: 'When he heard this, he was very surprised.', why: 'duy- + -unca means "upon hearing / when he heard".' },
      { tr: 'Parayı alınca hemen çıktı.', mark: 'alınca', en: 'As soon as he got the money, he left.', why: 'al- + -ınca means "when / as soon as he took".' },
    ],
  },

  'while-ken': {
    tag: 'while-ken',
    title: 'Actions happening at the same time: -ken',
    ending: '-ken',
    summary: 'Means "while…" or "when…" during an ongoing state or action.',
    rule: [
      'Unlike almost every other Turkish ending, -ken never changes its vowel. You attach -ken straight onto a verb tense (gelirken = while coming, uyuyorken = while sleeping) or onto a noun/adjective (çocukken = when I was a child, hazır + ken = while ready).',
      'After a vowel, it takes a y: buradayken (while here), hastayken (while sick).',
    ],
    watchFor: [
      'Watch out for standalone words ending in -ken that are not this ending, such as erken ("early").',
    ],
    examples: [
      { tr: 'Eve yürürken seni gördüm.', mark: 'yürürken', en: 'I saw you while walking home.', why: 'yürür + -ken means "while walking".' },
      { tr: 'Çocukken burada oynardık.', mark: 'Çocukken', en: 'When we were kids, we used to play here.', why: 'çocuk + -ken means "while a child".' },
      { tr: 'Hazırken konuşalım.', mark: 'Hazırken', en: 'Let’s talk while we are ready.', why: 'hazır + -ken means "while ready".' },
    ],
  },

  'and-then-ip': {
    tag: 'and-then-ip',
    title: 'Chaining two verbs: -ip / -ıp',
    ending: '-ıp / -ip / -up / -üp',
    summary: 'Means "…and (then)…" by borrowing the tense and person from the final verb.',
    rule: [
      'When two verbs share the same subject and tense, Turkish often puts -ıp, -ip, -up, or -üp on the first verb and puts the real tense and person ending only on the second verb.',
      'Read gidip aldım as "I went and bought" — gidip borrows "I" and "past" from aldım.',
    ],
    examples: [
      { tr: 'Markete gidip ekmek aldım.', mark: 'gidip', en: 'I went to the store and bought bread.', why: 'git- + -ip borrows "I" and past tense from aldım.' },
      { tr: 'Oturup biraz konuşalım.', mark: 'Oturup', en: 'Let’s sit down and talk for a bit.', why: 'otur- + -up shares "let’s" with konuşalım.' },
      { tr: 'Çekip gideceğiz buralardan.', mark: 'Çekip', en: 'We will pack up and leave these places.', why: 'çek- + -ip links straight into gideceğiz ("we will go").' },
    ],
  },

  'purpose-mek-icin': {
    tag: 'purpose-mek-icin',
    title: 'Purpose: -mek için',
    ending: '-mak / -mek için',
    summary: 'Means "in order to…" or "to…" (showing why someone acts).',
    rule: [
      'Put the dictionary verb (-mak or -mek) right before için to say "in order to…": görmek için (to see), almak için (in order to buy).',
      'When a specific person has to act, you will also see -ma/-me + person before için: gitmem için ("for me to go"), anlamamız için ("for us to understand").',
    ],
    examples: [
      { tr: 'Seni görmek için geldim.', mark: 'görmek için', en: 'I came to see you.', why: 'görmek + için states the purpose ("in order to see").' },
      { tr: 'Ekmek almak için dışarı çıktı.', mark: 'almak için', en: 'He went outside to buy bread.', why: 'almak + için explains why he went outside.' },
      { tr: 'Bunu çözmek için zaman lazım.', mark: 'çözmek için', en: 'We need time to solve this.', why: 'çözmek + için means "in order to solve".' },
    ],
  },

  'if-se': {
    tag: 'if-se',
    title: 'Conditions and wishes: -se / -sa',
    ending: '-sa / -se',
    summary: 'Means "if…" or "if only / I wish…".',
    rule: [
      'Spot -sa or -se (followed by a person ending like -m, -n, -k, -niz, -ler) to see an "if" clause: gelsen (if you come), istesek (if we wanted), biliyorsan (if you know).',
      'With keşke ("if only") or on its own as a question, it expresses a wish or wonder: Alsam mı? ("Should I take it?").',
    ],
    watchFor: [
      'A few everyday connector words end in -se/-sa on their own: yoksa ("or else / otherwise") and neyse ("anyway").',
    ],
    examples: [
      { tr: 'İstiyorsan hemen gidelim.', mark: 'İstiyorsan', en: 'If you want, let’s go right away.', why: 'iste + iyor + sa + n puts "if" right inside the verb ("if you want").' },
      { tr: 'Dolabı açsak ne olur?', mark: 'açsak', en: 'What happens if we open the wardrobe?', why: 'aç- + -sa + -k means "if we open".' },
      { tr: 'Keşke biraz zamanım olsa.', mark: 'olsa', en: 'If only I had a little time.', why: 'ol- + -sa expresses a wish ("if there were").' },
    ],
  },
};
