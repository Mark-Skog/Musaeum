/**
 * Deterministic, 100% offline smart dehyphenation for copied text and annotation quotes.
 *
 * Joins wrapped mid-word line-break splits (`"primi-\ntivos"` -> `"primitivos"`) while preserving
 * legitimate hyphens in Portuguese enclitics (`"deixe-\na"` -> `"deixe-a"`, `"fazê-\nlo"` -> `"fazê-lo"`),
 * Portuguese/English prefixes and compounds (`"guarda-\nchuva"`, `"micro-\nondas"`, `"real-\ntime"`,
 * `"self-\ncontained"`, `"São-\nPaulo"`, `"TCP-\nIP"`), and book-attested forms from local context.
 */

const SOFT_HYPHEN = '\u00AD';

/** Portuguese clitic pronouns recognized in enclisis (`verb-clitic`). */
const PT_CLITICS = new Set([
  'a',
  'o',
  'as',
  'os',
  'la',
  'lo',
  'las',
  'los',
  'na',
  'no',
  'nas',
  'nos',
  'me',
  'te',
  'se',
  'lhe',
  'lhes',
  'vos',
]);

/** Monosyllabic / short verb forms that take enclitics directly. */
const PT_SHORT_VERBS = new Set([
  'dá',
  'dê',
  'vê',
  'lê',
  'crê',
  'põe',
  'há',
  'é',
  'vá',
  'sê',
  'dói',
  'faz',
  'fez',
  'diz',
  'traz',
  'pôs',
  'pus',
  'quis',
  'vem',
  'vêm',
  'tem',
  'têm',
  'foi',
  'vai',
  'dei',
  'deu',
  'viu',
  'riu',
  'ir',
  'rir',
  'ver',
  'ler',
  'dar',
  'ter',
  'ser',
  'pôr',
]);

/** English diphthong + `-se` stems that are single words (`house`, `mouse`, `noise`, `raise`, ...). */
const EN_DIPHTHONG_SE_STEMS = new Set([
  'hou',
  'mou',
  'spou',
  'blou',
  'arou',
  'carou',
  'dou',
  'lou',
  'grou',
  'noi',
  'poi',
  'rai',
  'prai',
  'cau',
  'pau',
  'clau',
  'applau',
  'becau',
]);

/** Common `-ir` verb stems whose assimilated infinitive ends in unaccented `-i` before `-lo/-la/-los/-las`. */
const PT_IR_LO_STEMS = new Set([
  'abri',
  'adquiri',
  'assumi',
  'atingi',
  'cobri',
  'conduzi',
  'consumi',
  'cumpri',
  'defini',
  'descobri',
  'dirigi',
  'dividi',
  'exigi',
  'feri',
  'garanti',
  'impedi',
  'inseri',
  'ouvi',
  'parti',
  'pedi',
  'permiti',
  'preferi',
  'produzi',
  'puni',
  'reduzi',
  'referi',
  'repeti',
  'reuni',
  'segui',
  'senti',
  'servi',
  'traduzi',
  'transferi',
  'uni',
  'vesti',
]);

/** 1sg indicative verb forms ending in `-o` that plausibly take `-a/-o/-as/-os`. */
const PT_FIRST_SG_O_VERBS = new Set([
  'amo',
  'acho',
  'busco',
  'chamo',
  'coloco',
  'conheço',
  'considero',
  'deixo',
  'desejo',
  'digo',
  'encontro',
  'entrego',
  'espero',
  'faço',
  'guardo',
  'julgo',
  'lembro',
  'levo',
  'mando',
  'mostro',
  'olho',
  'ouço',
  'peço',
  'pego',
  'ponho',
  'posso',
  'quero',
  'recebo',
  'salvo',
  'sinto',
  'sirvo',
  'tenho',
  'tiro',
  'tomo',
  'trago',
  'uso',
  'vejo',
]);

/** Single unhyphenated Portuguese words starting with tonic `pré-`, `pós-`, or `pró-`. */
const PT_SINGLE_TONIC_WORDS = new Set([
  'prédio',
  'prédios',
  'prêmio',
  'prêmios',
  'préstimo',
  'préstimos',
  'prévio',
  'prévia',
  'prévios',
  'prévias',
  'pródigo',
  'pródiga',
  'pródigos',
  'pródigas',
  'prólogo',
  'prólogos',
  'próprio',
  'própria',
  'próprios',
  'próprias',
  'próspero',
  'próspera',
  'prósperos',
  'prósperas',
  'próstata',
  'prótese',
  'próteses',
  'próton',
  'prótons',
  'próximo',
  'próxima',
  'próximos',
  'próximas',
  'póstumo',
  'póstuma',
  'póstumos',
  'póstumas',
  'póster',
]);

/** Prefixes that preserve hyphen before `h` or the identical vowel under the Portuguese Orthographic Agreement. */
const VOWEL_PREFIXES = new Set([
  'anti',
  'arqui',
  'auto',
  'bio',
  'contra',
  'eletro',
  'extra',
  'foto',
  'geo',
  'hidro',
  'infra',
  'intra',
  'macro',
  'maxi',
  'mega',
  'micro',
  'mini',
  'multi',
  'neo',
  'paleo',
  'pluri',
  'proto',
  'pseudo',
  'psico',
  'retro',
  'semi',
  'sobre',
  'socio',
  'supra',
  'tele',
  'termo',
  'ultra',
]);

/** Inflectional / derivational suffixes of `guardar` and `portar` that are single words, not compounds. */
const VERB_INFLECTION_SUFFIXES = new Set([
  'm',
  's',
  'r',
  'l',
  'is',
  'va',
  'vam',
  'vas',
  'do',
  'da',
  'dos',
  'das',
  'ndo',
  'ra',
  'ram',
  'ras',
  'rá',
  'rão',
  'ria',
  'riam',
  'rias',
  'rem',
  'res',
  'rmos',
  'rdes',
  'sse',
  'ssem',
  'sses',
  'ste',
  'stes',
  'dor',
  'dora',
  'dores',
  'doras',
  'mento',
  'mentos',
  'gem',
  'gens',
  'mente',
  'nto',
  'ntos',
  'ção',
  'ções',
  'vel',
  'veis',
]);

/** Standalone role/status nouns that keep a hyphen after `ex-` in Portuguese and English. */
const EX_ROLE_NOUNS = new Set([
  'aluno',
  'aluna',
  'alunos',
  'alunas',
  'amigo',
  'amiga',
  'amigos',
  'amigas',
  'atleta',
  'chefe',
  'cliente',
  'colega',
  'combatente',
  'companheiro',
  'companheira',
  'conjugê',
  'cônjuge',
  'deputado',
  'deputada',
  'diretor',
  'diretora',
  'dono',
  'dona',
  'empregado',
  'empregada',
  'esposa',
  'esposo',
  'funcionário',
  'funcionária',
  'gerente',
  'governador',
  'governadora',
  'integrante',
  'jogador',
  'jogadora',
  'juiz',
  'juíza',
  'líder',
  'marido',
  'membro',
  'militar',
  'ministro',
  'ministra',
  'mulher',
  'namorado',
  'namorada',
  'noivo',
  'noiva',
  'padre',
  'patrão',
  'patroa',
  'policial',
  'prefeito',
  'prefeita',
  'presidente',
  'professor',
  'professora',
  'rei',
  'rainha',
  'senador',
  'senadora',
  'sócio',
  'sócia',
  'soldado',
  'vizinho',
  'vizinha',
  'boss',
  'boyfriend',
  'champion',
  'chief',
  'client',
  'colleague',
  'communist',
  'convict',
  'cop',
  'director',
  'employee',
  'fiance',
  'fiancée',
  'friend',
  'girlfriend',
  'governor',
  'husband',
  'judge',
  'king',
  'leader',
  'manager',
  'mayor',
  'member',
  'minister',
  'officer',
  'owner',
  'partner',
  'player',
  'police',
  'president',
  'prisoner',
  'queen',
  'senator',
  'smoker',
  'soldier',
  'spouse',
  'student',
  'teacher',
  'wife',
  'worker',
]);

const REAL_COMPOUND_RIGHTS = new Set(['time', 'world', 'life', 'estate', 'valued']);

const CO_COMPOUND_RIGHTS = new Set([
  'author',
  'authored',
  'authoring',
  'authors',
  'chair',
  'chairs',
  'creator',
  'creators',
  'defendant',
  'director',
  'directors',
  'driver',
  'ed',
  'editor',
  'editors',
  'exist',
  'existence',
  'existent',
  'existing',
  'exists',
  'founder',
  'founded',
  'founders',
  'host',
  'hosts',
  'investigator',
  'leader',
  'leaders',
  'occurrence',
  'occurrences',
  'op',
  'ops',
  'opt',
  'opted',
  'opting',
  'owner',
  'owners',
  'pilot',
  'pilots',
  'plaintiff',
  'Pay',
  'pay',
  'prime',
  'processor',
  'processors',
  'producer',
  'producers',
  'sign',
  'signer',
  'sponsor',
  'sponsors',
  'star',
  'stars',
  'worker',
  'workers',
  'writer',
  'writers',
]);

const MID_COMPOUND_RIGHTS = new Set([
  'afternoon',
  'air',
  'autumn',
  'career',
  'century',
  'course',
  'decade',
  'eighties',
  'fifties',
  'flight',
  'forties',
  'level',
  'life',
  'morning',
  'nineties',
  'point',
  'range',
  'season',
  'section',
  'sentence',
  'seventies',
  'sixties',
  'size',
  'sized',
  'spring',
  'stream',
  'summer',
  'term',
  'terms',
  'thirties',
  'twenties',
  'week',
  'winter',
  'year',
]);

const ANTI_COMPOUND_RIGHTS = new Set([
  'aircraft',
  'aliasing',
  'anxiety',
  'bacterial',
  'bias',
  'cancer',
  'capitalist',
  'choice',
  'colonial',
  'communist',
  'corruption',
  'crime',
  'democratic',
  'depressant',
  'discrimination',
  'doping',
  'dumping',
  'establishment',
  'fascist',
  'fraud',
  'freeze',
  'glare',
  'government',
  'gravity',
  'hero',
  'herói',
  'imperialist',
  'inflammatory',
  'inflamatório',
  'inflamatória',
  'intellectual',
  'lock',
  'matter',
  'missile',
  'monopoly',
  'nuclear',
  'oxidant',
  'piracy',
  'pollution',
  'poverty',
  'racism',
  'racist',
  'radiation',
  'religious',
  'rollback',
  'semitic',
  'semitism',
  'slip',
  'smoking',
  'social',
  'spam',
  'spyware',
  'static',
  'submarine',
  'tank',
  'terror',
  'terrorism',
  'terrorist',
  'theft',
  'trust',
  'vaccine',
  'viral',
  'virus',
  'war',
  'western',
]);

const NON_JOINED_EXCEPTIONS = new Set([
  'agenarian',
  'chalant',
  'chalantly',
  'conformist',
  'descript',
  'entity',
  'pareil',
  'plus',
  'plussed',
  'proliferation',
  'sense',
  'sensical',
  'sequitur',
  'stop',
]);

const SELF_JOINED_EXCEPTIONS = new Set([
  'ish',
  'ishly',
  'ishness',
  'less',
  'lessly',
  'lessness',
  'same',
]);

const WELL_JOINED_EXCEPTIONS = new Set(['ing', 'ings', 'ington', 'ness']);

const CROSS_JOINED_EXCEPTIONS = new Set([
  'bar',
  'bars',
  'bow',
  'bows',
  'ed',
  'er',
  'ers',
  'es',
  'est',
  'fire',
  'ing',
  'ings',
  'over',
  'overs',
  'road',
  'roads',
  'walk',
  'walks',
  'way',
  'ways',
  'wise',
  'word',
  'words',
]);

const MAL_COMPOUND_RIGHTS = new Set([
  'acabado',
  'acabada',
  'acostumado',
  'acostumada',
  'afortunado',
  'afortunada',
  'agradecido',
  'agradecida',
  'amado',
  'amada',
  'arrumado',
  'arrumada',
  'assombrado',
  'assombrada',
  'aventurado',
  'aventurada',
  'educado',
  'educada',
  'encarado',
  'encarada',
  'entendido',
  'entendidos',
  'estar',
  'explicado',
  'explicada',
  'humorado',
  'humorada',
  'humorados',
  'humoradas',
  'informado',
  'informada',
  'intencionado',
  'intencionada',
  'interpretado',
  'interpretada',
  'ouvido',
  'usado',
  'usada',
  'visto',
  'vista',
]);

const ACRONYM_RIGHTS = new Set([
  'API',
  'BIOS',
  'CLI',
  'CORS',
  'CPU',
  'CSS',
  'CSRF',
  'DOM',
  'DOS',
  'DVD',
  'FBO',
  'FIFO',
  'GPU',
  'GRPC',
  'GUI',
  'HTML',
  'HTTP',
  'IDE',
  'IPC',
  'IPV4',
  'IPV6',
  'JSON',
  'LAN',
  'LCD',
  'LED',
  'LIFO',
  'OCR',
  'OIDC',
  'PDF',
  'RAM',
  'REST',
  'ROM',
  'RPC',
  'SAML',
  'SDK',
  'SHM',
  'SIMD',
  'SQL',
  'SSH',
  'SSL',
  'TCP',
  'TLS',
  'TOML',
  'UDP',
  'URI',
  'URL',
  'USB',
  'UTF8',
  'UUID',
  'WAN',
  'XML',
  'YAML',
]);

const PROPER_COMPOUND_PREFIXES = new Set([
  'afro',
  'além',
  'anglo',
  'anti',
  'aquém',
  'austro',
  'ex',
  'franco',
  'grã',
  'grão',
  'greco',
  'hispano',
  'indo',
  'inter',
  'ítalo',
  'luso',
  'mid',
  'neo',
  'non',
  'pan',
  'post',
  'pre',
  'pro',
  'pré',
  'pró',
  'pós',
  'pseudo',
  'recém',
  'sino',
  'sub',
  'são',
  'teuto',
  'trans',
  'vice',
]);

function baseVowel(ch: string): string | null {
  switch (ch) {
    case 'a':
    case 'á':
    case 'à':
    case 'â':
    case 'ã':
      return 'a';
    case 'e':
    case 'é':
    case 'ê':
      return 'e';
    case 'i':
    case 'í':
      return 'i';
    case 'o':
    case 'ó':
    case 'ô':
    case 'õ':
      return 'o';
    case 'u':
    case 'ú':
      return 'u';
    default:
      return null;
  }
}

function hasGraphicAccent(word: string): boolean {
  return /[áàâãéêíóôõú]/i.test(word);
}

function startsUpper(word: string): boolean {
  const first = word.codePointAt(0);
  if (first === undefined) {
    return false;
  }
  const ch = String.fromCodePoint(first);
  return /^\p{Lu}$/u.test(ch);
}

function hasLower(word: string): boolean {
  return /\p{Ll}/u.test(word);
}

/** Rule 2: Portuguese enclitic pronouns attached to a plausible verb stem. */
function isPortugueseEnclitic(left: string, right: string): boolean {
  if (!/^\p{Ll}+$/u.test(right)) {
    return false;
  }
  const leftLower = left.toLowerCase();
  if (leftLower === 'há' && right === 'de') {
    return true;
  }
  if (!PT_CLITICS.has(right)) {
    return false;
  }

  // Assimilated `-lo/-la/-los/-las` after `-r/-s/-z` drop (`fazê-lo`, `amá-la`, `pô-lo`, `fazemo-lo`, `parti-lo`).
  if (right === 'lo' || right === 'la' || right === 'los' || right === 'las') {
    if (/[áêíôú]$/.test(leftLower)) {
      return true;
    }
    if (leftLower.length >= 4 && leftLower.endsWith('mo')) {
      return true;
    }
    return PT_IR_LO_STEMS.has(leftLower);
  }

  // Nasal `-no/-na/-nos/-nas` after `-m`, `-ão`, `-õe` (`amam-no`, `põem-na`, `dão-nos`).
  if (right === 'no' || right === 'na' || right === 'nos' || right === 'nas') {
    if (leftLower.endsWith('m') || leftLower.endsWith('ão') || leftLower.endsWith('õe')) {
      return true;
    }
    if (right !== 'nos') {
      return false;
    }
  }

  // Known short/irregular verb forms (`dê-lhe`, `vê-se`, `diz-lhe`, `fez-se`, `foi-se`, `pôr-se`).
  if (PT_SHORT_VERBS.has(leftLower)) {
    // Avoid `ver-me` ("verme") and `ser-vos` ("servos") unless attested by context.
    if ((leftLower === 'ver' && right === 'me') || (leftLower === 'ser' && right === 'vos')) {
      return false;
    }
    return true;
  }

  // Nasal & oral diphthongs at the end of conjugated verbs (`tornou-se`, `pediu-lhe`, `deram-me`, `dizem-nos`).
  if (
    leftLower.endsWith('am') ||
    leftLower.endsWith('em') ||
    leftLower.endsWith('êm') ||
    leftLower.endsWith('ão') ||
    leftLower.endsWith('õe')
  ) {
    return leftLower.length >= 3;
  }
  if (
    leftLower.endsWith('ou') ||
    leftLower.endsWith('eu') ||
    leftLower.endsWith('iu') ||
    leftLower.endsWith('ei') ||
    leftLower.endsWith('oi') ||
    leftLower.endsWith('ai')
  ) {
    if (right === 'se' && EN_DIPHTHONG_SE_STEMS.has(leftLower)) {
      return false;
    }
    return leftLower.length >= 4;
  }

  // Direct object `-a/-o/-as/-os` after unaccented `-e` or `-a` verb stems (`deixe-a`, `olhe-o`, `chama-os`).
  if (right === 'a' || right === 'o' || right === 'as' || right === 'os') {
    if (leftLower.length >= 3 && !hasGraphicAccent(leftLower)) {
      if (leftLower.endsWith('e') || leftLower.endsWith('a')) {
        return true;
      }
      if (leftLower.endsWith('o') && PT_FIRST_SG_O_VERBS.has(leftLower)) {
        return true;
      }
    }
    return false;
  }

  // Indirect `-lhe/-lhes` after consonant-final (`-r/-z/-s`) or `-sse/-mos` verb forms (`dar-lhe`, `disse-lhe`).
  if (right === 'lhe' || right === 'lhes') {
    if (/[rzs]$/.test(leftLower) && leftLower.length >= 3) {
      return true;
    }
    if (leftLower.endsWith('sse') || leftLower.endsWith('trouxe') || leftLower.endsWith('mos')) {
      return true;
    }
    return false;
  }

  // Infinitive + reflexive/clitic (`tornar-se`, `sentir-se`, `fazer-se`, `lembrar-me`, `ajudar-nos`).
  if (right === 'se' || right === 'me' || right === 'nos' || right === 'vos') {
    const multiSyllableArIr =
      leftLower.length >= 4 &&
      /[aeiouáéíóúâêôãõ][^aeiouáéíóúâêôãõ]+(?:ar|ir)$/.test(leftLower) &&
      leftLower !== 'rehear' &&
      !(right === 'me' && (leftLower === 'alar' || leftLower === 'char' || leftLower === 'fir'));
    if (multiSyllableArIr) {
      return true;
    }
    if (
      right === 'se' &&
      leftLower.length >= 4 &&
      leftLower.endsWith('er') &&
      !/(?:vers|mers|pers|hor|nur|pur|cur|wor|coar|hoar|endor|remor|hear)er?$/.test(leftLower) &&
      /[aeiouáéíóúâêôãõ][^aeiouáéíóúâêôãõ]+er$/.test(leftLower)
    ) {
      return true;
    }
  }

  // 3sg indicative/preterite + `-se` / `-me` (`trata-se`, `chama-se`, `abre-se`, `disse-me`, `disse-nos`).
  if ((right === 'me' || right === 'nos') && (leftLower.endsWith('sse') || leftLower === 'trouxe')) {
    return true;
  }
  if (right === 'se' && leftLower.length >= 4 && !hasGraphicAccent(leftLower)) {
    if (
      leftLower.endsWith('a') &&
      !leftLower.endsWith('ea') &&
      !/(?:^ba|^ca|^fa|^ra|purcha|databa|era|aba|enca|phr?a)$/.test(leftLower)
    ) {
      return true;
    }
    if (
      leftLower.endsWith('e') &&
      !/(?:^the|^obe|chine|japane|portugue|dioce|chee|gee|pre|intere|estre|impa|cla|pa|to|po|fo)$/.test(
        leftLower,
      )
    ) {
      return true;
    }
  }

  return false;
}

/** Rule 3: Unambiguous Portuguese/English prefixes, compounds, proper nouns, and acronyms. */
function isPreservedCompound(left: string, right: string): boolean {
  if (left.length === 0 || right.length === 0) {
    return false;
  }

  // Numeric segments (`UTF-8`, `COVID-19`, `1990-2000`, `mid-1990s`).
  if (/\d/.test(left) || /\d/.test(right)) {
    return true;
  }

  // Acronym compounds (`TCP-IP`, `MS-DOS`, `CD-ROM`, `UTF-8`).
  if (/^[A-Z]{2,5}$/.test(left) && (/^[A-Z]{2,3}$/.test(right) || ACRONYM_RIGHTS.has(right))) {
    return true;
  }

  const leftLower = left.toLowerCase();
  const rightLower = right.toLowerCase();

  // Capitalized proper-noun compounds (`São-Paulo`, `Jean-Jacques`, `Anglo-Saxon`, `anti-American`).
  if (startsUpper(right)) {
    if (startsUpper(left) && hasLower(left)) {
      return true;
    }
    if (!startsUpper(left) && PROPER_COMPOUND_PREFIXES.has(leftLower)) {
      return true;
    }
  }

  // Tonic Portuguese prefixes that always keep their hyphen (`recém-`, `além-`, `aquém-`, `grão-`, `grã-`).
  if (
    (leftLower === 'recém' ||
      leftLower === 'além' ||
      leftLower === 'aquém' ||
      leftLower === 'grão' ||
      leftLower === 'grã') &&
    rightLower.length >= 2
  ) {
    return true;
  }

  // `pré-`, `pós-`, `pró-` (excluding single proparoxytone/paroxytone words like `próximo`, `prédio`, `póstumo`).
  if (
    (leftLower === 'pré' || leftLower === 'pós' || leftLower === 'pró') &&
    rightLower.length >= 3 &&
    !PT_SINGLE_TONIC_WORDS.has(leftLower + rightLower)
  ) {
    return true;
  }

  // `vice-` (`vice-presidente`, `vice-rei`, `vice-versa`, excluding `Vicente`).
  if (
    leftLower === 'vice' &&
    rightLower.length >= 3 &&
    !rightLower.startsWith('nt') &&
    rightLower !== 'roy'
  ) {
    return true;
  }

  // `sem-`, `bem-`, `mal-`.
  if (
    leftLower === 'sem' &&
    rightLower.length >= 3 &&
    (rightLower === 'par' ||
      (!rightLower.startsWith('p') &&
        !rightLower.startsWith('b') &&
        !rightLower.startsWith('in') &&
        !rightLower.startsWith('it')))
  ) {
    return true;
  }
  if (leftLower === 'bem' && rightLower.length >= 3 && rightLower !== 'ol' && rightLower !== 'óis') {
    return true;
  }
  if (leftLower === 'mal' && MAL_COMPOUND_RIGHTS.has(rightLower)) {
    return true;
  }

  // `guarda-` and `porta-` compounds (`guarda-chuva`, `guarda-roupa`, `porta-voz`, `porta-aviões`).
  if (
    (leftLower === 'guarda' || leftLower === 'porta') &&
    rightLower.length >= 2 &&
    !VERB_INFLECTION_SUFFIXES.has(rightLower)
  ) {
    return true;
  }

  // Portuguese Orthographic Agreement: vowel-ending prefix before `h` or identical vowel (`micro-ondas`, `auto-hipnose`, `contra-ataque`).
  if (VOWEL_PREFIXES.has(leftLower) && rightLower.length >= 3) {
    const prefixEnd = baseVowel(leftLower[leftLower.length - 1]);
    const rightStart = baseVowel(rightLower[0]);
    if (rightLower.startsWith('h') || (prefixEnd !== null && prefixEnd === rightStart)) {
      return true;
    }
  }

  // `ex-` before role/status nouns (`ex-presidente`, `ex-husband`, NOT `ex-plicação`).
  if (leftLower === 'ex' && EX_ROLE_NOUNS.has(rightLower)) {
    return true;
  }

  // English compound prefixes (`self-`, `non-`, `co-`, `mid-`, `anti-`, `cross-`, `well-`, `real-`).
  if (leftLower === 'self' && rightLower.length >= 3 && !SELF_JOINED_EXCEPTIONS.has(rightLower)) {
    return true;
  }
  if (leftLower === 'well' && rightLower.length >= 3 && !WELL_JOINED_EXCEPTIONS.has(rightLower)) {
    return true;
  }
  if (leftLower === 'cross' && rightLower.length >= 3 && !CROSS_JOINED_EXCEPTIONS.has(rightLower)) {
    return true;
  }
  if (leftLower === 'real' && REAL_COMPOUND_RIGHTS.has(rightLower)) {
    return true;
  }
  if (leftLower === 'co' && CO_COMPOUND_RIGHTS.has(rightLower)) {
    return true;
  }
  if (leftLower === 'mid' && MID_COMPOUND_RIGHTS.has(rightLower)) {
    return true;
  }
  if (leftLower === 'anti' && ANTI_COMPOUND_RIGHTS.has(rightLower)) {
    return true;
  }
  if (leftLower === 'non' && rightLower.length >= 4 && !NON_JOINED_EXCEPTIONS.has(rightLower)) {
    return true;
  }

  return false;
}

interface VocabularyOracle {
  readonly joined: ReadonlySet<string>;
  readonly hyphenated: ReadonlySet<string>;
}

/** Extracts whole-word unsplit and inline-hyphenated forms from surrounding page/chapter text. */
function buildVocabularyOracle(context: string | undefined): VocabularyOracle | null {
  if (context === undefined || context.trim() === '') {
    return null;
  }
  const normalized = context.replace(/\r\n?/g, '\n');
  const joined = new Set<string>();
  const hyphenated = new Set<string>();

  // Inline hyphenated words on a single line (not across a newline).
  const hyphRe = /([\p{L}\p{M}\p{N}]+)[-\u2010\u2011]([\p{L}\p{M}\p{N}]+)/gu;
  for (const match of normalized.matchAll(hyphRe)) {
    hyphenated.add(`${match[1].toLowerCase()}-${match[2].toLowerCase()}`);
  }

  // Standalone unhyphenated tokens (ignoring tokens immediately adjacent to a hyphen or soft hyphen).
  const wordRe = /[\p{L}\p{M}\p{N}]+/gu;
  for (const match of normalized.matchAll(wordRe)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const before = start > 0 ? normalized[start - 1] : '';
    const after = end < normalized.length ? normalized[end] : '';
    if (
      before === '-' ||
      before === '\u2010' ||
      before === '\u2011' ||
      before === SOFT_HYPHEN ||
      after === '-' ||
      after === '\u2010' ||
      after === '\u2011' ||
      after === SOFT_HYPHEN
    ) {
      continue;
    }
    joined.add(match[0].toLowerCase());
  }

  return { joined, hyphenated };
}

function decideLineBreakHyphen(
  left: string,
  hyphen: string,
  right: string,
  oracle: VocabularyOracle | null,
): string {
  // Rule 1: Soft hyphen (`\u00AD`) always strips the soft hyphen and joins directly.
  if (hyphen === SOFT_HYPHEN) {
    return `${left}${right}`;
  }

  // Rule 2: Portuguese enclitics following a plausible verb stem.
  if (isPortugueseEnclitic(left, right)) {
    return `${left}-${right}`;
  }

  // Rule 3: Unambiguous PT/EN compound prefixes, proper-noun compounds, and acronyms.
  if (isPreservedCompound(left, right)) {
    return `${left}-${right}`;
  }

  // Rule 4: Book-local vocabulary oracle when available, otherwise default split-word join.
  if (oracle !== null) {
    const joinedKey = `${left}${right}`.toLowerCase();
    const hyphKey = `${left}-${right}`.toLowerCase();
    const hasJoined = oracle.joined.has(joinedKey);
    const hasHyph = oracle.hyphenated.has(hyphKey);
    if (hasHyph && !hasJoined) {
      return `${left}-${right}`;
    }
    if (hasJoined && !hasHyph) {
      return `${left}${right}`;
    }
  }

  return `${left}${right}`;
}

const LINE_BREAK_HYPHEN_RE =
  /([\p{L}\p{M}\p{N}]+)([-\u2010\u2011\u00AD])[ \t]*\n[ \t]*([\p{L}\p{M}\p{N}]+)/u;

function dehyphenateParagraph(paragraph: string, oracle: VocabularyOracle | null): string {
  let current = paragraph;
  // Loop handles words split across consecutive line breaks (e.g., narrow columns).
  for (let guard = 0; guard < 1024; guard++) {
    const match = LINE_BREAK_HYPHEN_RE.exec(current);
    if (match === null || match.index === undefined) {
      break;
    }
    const replacement = decideLineBreakHyphen(match[1], match[2], match[3], oracle);
    current =
      current.slice(0, match.index) + replacement + current.slice(match.index + match[0].length);
  }
  // Strip any remaining inline soft hyphens inside words, trim leading/trailing single newlines,
  // and join normal non-hyphenated line wraps with a single space.
  return current
    .replace(/([\p{L}\p{M}])\u00AD([\p{L}\p{M}])/gu, '$1$2')
    .replace(/^\n+|\n+$/g, '')
    .replace(/[ \t]*\n[ \t]*/g, ' ');
}

/**
 * Dehyphenates multi-line copied text while preserving `\n\n` paragraph boundaries and joining
 * normal single line breaks with a single space.
 */
export function dehyphenate(text: string, context?: string): string {
  if (text === '') {
    return '';
  }
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized.includes('\n') && !normalized.includes(SOFT_HYPHEN)) {
    return text;
  }
  const oracle = buildVocabularyOracle(context);
  return normalized
    .split(/\n[ \t]*\n+/)
    .map((paragraph) => dehyphenateParagraph(paragraph, oracle))
    .join('\n\n');
}

/**
 * Dehyphenates text and normalizes whitespace to a single-line annotation quote.
 */
export function dehyphenateQuote(text: string, context?: string): string {
  return dehyphenate(text, context).replace(/\s+/g, ' ').trim();
}
