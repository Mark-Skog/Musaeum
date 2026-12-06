//! Deterministic, 100% offline smart dehyphenation for copied text and annotation quotes.
//!
//! Joins wrapped mid-word line-break splits (`"primi-\ntivos"` -> `"primitivos"`) while preserving
//! legitimate hyphens in Portuguese enclitics (`"deixe-\na"` -> `"deixe-a"`, `"fazê-\nlo"` -> `"fazê-lo"`),
//! Portuguese/English prefixes and compounds (`"guarda-\nchuva"`, `"micro-\nondas"`, `"real-\ntime"`,
//! `"self-\ncontained"`, `"São-\nPaulo"`, `"TCP-\nIP"`), and book-attested forms from local context.

use std::collections::HashSet;

const SOFT_HYPHEN: char = '\u{00AD}';

const PT_CLITICS: &[&str] = &[
    "a", "o", "as", "os", "la", "lo", "las", "los", "na", "no", "nas", "nos", "me", "te", "se",
    "lhe", "lhes", "vos",
];

const PT_SHORT_VERBS: &[&str] = &[
    "dá", "dê", "vê", "lê", "crê", "põe", "há", "é", "vá", "sê", "dói", "faz", "fez", "diz",
    "traz", "pôs", "pus", "quis", "vem", "vêm", "tem", "têm", "foi", "vai", "dei", "deu", "viu",
    "riu", "ir", "rir", "ver", "ler", "dar", "ter", "ser", "pôr",
];

const EN_DIPHTHONG_SE_STEMS: &[&str] = &[
    "hou", "mou", "spou", "blou", "arou", "carou", "dou", "lou", "grou", "noi", "poi", "rai",
    "prai", "cau", "pau", "clau", "applau", "becau",
];

const PT_IR_LO_STEMS: &[&str] = &[
    "abri",
    "adquiri",
    "assumi",
    "atingi",
    "cobri",
    "conduzi",
    "consumi",
    "cumpri",
    "defini",
    "descobri",
    "dirigi",
    "dividi",
    "exigi",
    "feri",
    "garanti",
    "impedi",
    "inseri",
    "ouvi",
    "parti",
    "pedi",
    "permiti",
    "preferi",
    "produzi",
    "puni",
    "reduzi",
    "referi",
    "repeti",
    "reuni",
    "segui",
    "senti",
    "servi",
    "traduzi",
    "transferi",
    "uni",
    "vesti",
];

const PT_FIRST_SG_O_VERBS: &[&str] = &[
    "amo",
    "acho",
    "busco",
    "chamo",
    "coloco",
    "conheço",
    "considero",
    "deixo",
    "desejo",
    "digo",
    "encontro",
    "entrego",
    "espero",
    "faço",
    "guardo",
    "julgo",
    "lembro",
    "levo",
    "mando",
    "mostro",
    "olho",
    "ouço",
    "peço",
    "pego",
    "ponho",
    "posso",
    "quero",
    "recebo",
    "salvo",
    "sinto",
    "sirvo",
    "tenho",
    "tiro",
    "tomo",
    "trago",
    "uso",
    "vejo",
];

const PT_SINGLE_TONIC_WORDS: &[&str] = &[
    "prédio",
    "prédios",
    "prêmio",
    "prêmios",
    "préstimo",
    "préstimos",
    "prévio",
    "prévia",
    "prévios",
    "prévias",
    "pródigo",
    "pródiga",
    "pródigos",
    "pródigas",
    "prólogo",
    "prólogos",
    "próprio",
    "própria",
    "próprios",
    "próprias",
    "próspero",
    "próspera",
    "prósperos",
    "prósperas",
    "próstata",
    "prótese",
    "próteses",
    "próton",
    "prótons",
    "próximo",
    "próxima",
    "próximos",
    "próximas",
    "póstumo",
    "póstuma",
    "póstumos",
    "póstumas",
    "póster",
];

const VOWEL_PREFIXES: &[&str] = &[
    "anti", "arqui", "auto", "bio", "contra", "eletro", "extra", "foto", "geo", "hidro", "infra",
    "intra", "macro", "maxi", "mega", "micro", "mini", "multi", "neo", "paleo", "pluri", "proto",
    "pseudo", "psico", "retro", "semi", "sobre", "socio", "supra", "tele", "termo", "ultra",
];

const VERB_INFLECTION_SUFFIXES: &[&str] = &[
    "m", "s", "r", "l", "is", "va", "vam", "vas", "do", "da", "dos", "das", "ndo", "ra", "ram",
    "ras", "rá", "rão", "ria", "riam", "rias", "rem", "res", "rmos", "rdes", "sse", "ssem", "sses",
    "ste", "stes", "dor", "dora", "dores", "doras", "mento", "mentos", "gem", "gens", "mente",
    "nto", "ntos", "ção", "ções", "vel", "veis",
];

const EX_ROLE_NOUNS: &[&str] = &[
    "aluno",
    "aluna",
    "alunos",
    "alunas",
    "amigo",
    "amiga",
    "amigos",
    "amigas",
    "atleta",
    "chefe",
    "cliente",
    "colega",
    "combatente",
    "companheiro",
    "companheira",
    "cônjuge",
    "deputado",
    "deputada",
    "diretor",
    "diretora",
    "dono",
    "dona",
    "empregado",
    "empregada",
    "esposa",
    "esposo",
    "funcionário",
    "funcionária",
    "gerente",
    "governador",
    "governadora",
    "integrante",
    "jogador",
    "jogadora",
    "juiz",
    "juíza",
    "líder",
    "marido",
    "membro",
    "militar",
    "ministro",
    "ministra",
    "mulher",
    "namorado",
    "namorada",
    "noivo",
    "noiva",
    "padre",
    "patrão",
    "patroa",
    "policial",
    "prefeito",
    "prefeita",
    "presidente",
    "professor",
    "professora",
    "rei",
    "rainha",
    "senador",
    "senadora",
    "sócio",
    "sócia",
    "soldado",
    "vizinho",
    "vizinha",
    "boss",
    "boyfriend",
    "champion",
    "chief",
    "client",
    "colleague",
    "communist",
    "convict",
    "cop",
    "director",
    "employee",
    "fiance",
    "fiancée",
    "friend",
    "girlfriend",
    "governor",
    "husband",
    "judge",
    "king",
    "leader",
    "manager",
    "mayor",
    "member",
    "minister",
    "officer",
    "owner",
    "partner",
    "player",
    "police",
    "president",
    "prisoner",
    "queen",
    "senator",
    "smoker",
    "soldier",
    "spouse",
    "student",
    "teacher",
    "wife",
    "worker",
];

const REAL_COMPOUND_RIGHTS: &[&str] = &["time", "world", "life", "estate", "valued"];

const CO_COMPOUND_RIGHTS: &[&str] = &[
    "author",
    "authored",
    "authoring",
    "authors",
    "chair",
    "chairs",
    "creator",
    "creators",
    "defendant",
    "director",
    "directors",
    "driver",
    "ed",
    "editor",
    "editors",
    "exist",
    "existence",
    "existent",
    "existing",
    "exists",
    "founder",
    "founded",
    "founders",
    "host",
    "hosts",
    "investigator",
    "leader",
    "leaders",
    "occurrence",
    "occurrences",
    "op",
    "ops",
    "opt",
    "opted",
    "opting",
    "owner",
    "owners",
    "pay",
    "pilot",
    "pilots",
    "plaintiff",
    "prime",
    "processor",
    "processors",
    "producer",
    "producers",
    "sign",
    "signer",
    "sponsor",
    "sponsors",
    "star",
    "stars",
    "worker",
    "workers",
    "writer",
    "writers",
];

const MID_COMPOUND_RIGHTS: &[&str] = &[
    "afternoon",
    "air",
    "autumn",
    "career",
    "century",
    "course",
    "decade",
    "eighties",
    "fifties",
    "flight",
    "forties",
    "level",
    "life",
    "morning",
    "nineties",
    "point",
    "range",
    "season",
    "section",
    "sentence",
    "seventies",
    "sixties",
    "size",
    "sized",
    "spring",
    "stream",
    "summer",
    "term",
    "terms",
    "thirties",
    "twenties",
    "week",
    "winter",
    "year",
];

const ANTI_COMPOUND_RIGHTS: &[&str] = &[
    "aircraft",
    "aliasing",
    "anxiety",
    "bacterial",
    "bias",
    "cancer",
    "capitalist",
    "choice",
    "colonial",
    "communist",
    "corruption",
    "crime",
    "democratic",
    "depressant",
    "discrimination",
    "doping",
    "dumping",
    "establishment",
    "fascist",
    "fraud",
    "freeze",
    "glare",
    "government",
    "gravity",
    "hero",
    "herói",
    "imperialist",
    "inflammatory",
    "inflamatório",
    "inflamatória",
    "intellectual",
    "lock",
    "matter",
    "missile",
    "monopoly",
    "nuclear",
    "oxidant",
    "piracy",
    "pollution",
    "poverty",
    "racism",
    "racist",
    "radiation",
    "religious",
    "rollback",
    "semitic",
    "semitism",
    "slip",
    "smoking",
    "social",
    "spam",
    "spyware",
    "static",
    "submarine",
    "tank",
    "terror",
    "terrorism",
    "terrorist",
    "theft",
    "trust",
    "vaccine",
    "viral",
    "virus",
    "war",
    "western",
];

const NON_JOINED_EXCEPTIONS: &[&str] = &[
    "agenarian",
    "chalant",
    "chalantly",
    "conformist",
    "descript",
    "entity",
    "pareil",
    "plus",
    "plussed",
    "proliferation",
    "sense",
    "sensical",
    "sequitur",
    "stop",
];

const SELF_JOINED_EXCEPTIONS: &[&str] = &[
    "ish", "ishly", "ishness", "less", "lessly", "lessness", "same",
];

const WELL_JOINED_EXCEPTIONS: &[&str] = &["ing", "ings", "ington", "ness"];

const CROSS_JOINED_EXCEPTIONS: &[&str] = &[
    "bar", "bars", "bow", "bows", "ed", "er", "ers", "es", "est", "fire", "ing", "ings", "over",
    "overs", "road", "roads", "walk", "walks", "way", "ways", "wise", "word", "words",
];

const MAL_COMPOUND_RIGHTS: &[&str] = &[
    "acabado",
    "acabada",
    "acostumado",
    "acostumada",
    "afortunado",
    "afortunada",
    "agradecido",
    "agradecida",
    "amado",
    "amada",
    "arrumado",
    "arrumada",
    "assombrado",
    "assombrada",
    "aventurado",
    "aventurada",
    "educado",
    "educada",
    "encarado",
    "encarada",
    "entendido",
    "entendidos",
    "estar",
    "explicado",
    "explicada",
    "humorado",
    "humorada",
    "humorados",
    "humoradas",
    "informado",
    "informada",
    "intencionado",
    "intencionada",
    "interpretado",
    "interpretada",
    "ouvido",
    "usado",
    "usada",
    "visto",
    "vista",
];

const ACRONYM_RIGHTS: &[&str] = &[
    "API", "BIOS", "CLI", "CORS", "CPU", "CSS", "CSRF", "DOM", "DOS", "DVD", "FBO", "FIFO", "GPU",
    "GRPC", "GUI", "HTML", "HTTP", "IDE", "IPC", "IPV4", "IPV6", "JSON", "LAN", "LCD", "LED",
    "LIFO", "OCR", "OIDC", "PDF", "RAM", "REST", "ROM", "RPC", "SAML", "SDK", "SHM", "SIMD", "SQL",
    "SSH", "SSL", "TCP", "TLS", "TOML", "UDP", "URI", "URL", "USB", "UTF8", "UUID", "WAN", "XML",
    "YAML",
];

const PROPER_COMPOUND_PREFIXES: &[&str] = &[
    "afro", "além", "anglo", "anti", "aquém", "austro", "ex", "franco", "grã", "grão", "greco",
    "hispano", "indo", "inter", "ítalo", "luso", "mid", "neo", "non", "pan", "post", "pre", "pro",
    "pré", "pró", "pós", "pseudo", "recém", "sino", "sub", "são", "teuto", "trans", "vice",
];

fn is_combining_mark(ch: char) -> bool {
    matches!(
        ch,
        '\u{0300}'..='\u{036F}'
            | '\u{1AB0}'..='\u{1AFF}'
            | '\u{1DC0}'..='\u{1DFF}'
            | '\u{20D0}'..='\u{20FF}'
            | '\u{FE20}'..='\u{FE2F}'
    )
}

fn is_word_char(ch: char) -> bool {
    ch.is_alphanumeric() || is_combining_mark(ch)
}

fn is_hyphen_char(ch: char) -> bool {
    matches!(ch, '-' | '\u{2010}' | '\u{2011}' | SOFT_HYPHEN)
}

fn is_hard_hyphen_char(ch: char) -> bool {
    matches!(ch, '-' | '\u{2010}' | '\u{2011}')
}

fn char_len(word: &str) -> usize {
    word.chars().count()
}

fn base_vowel(ch: char) -> Option<char> {
    match ch {
        'a' | 'á' | 'à' | 'â' | 'ã' => Some('a'),
        'e' | 'é' | 'ê' => Some('e'),
        'i' | 'í' => Some('i'),
        'o' | 'ó' | 'ô' | 'õ' => Some('o'),
        'u' | 'ú' => Some('u'),
        _ => None,
    }
}

fn is_pt_vowel(ch: char) -> bool {
    base_vowel(ch).is_some()
}

fn has_graphic_accent(word: &str) -> bool {
    word.chars().any(|ch| {
        matches!(
            ch,
            'á' | 'à'
                | 'â'
                | 'ã'
                | 'é'
                | 'ê'
                | 'í'
                | 'ó'
                | 'ô'
                | 'õ'
                | 'ú'
                | 'Á'
                | 'À'
                | 'Â'
                | 'Ã'
                | 'É'
                | 'Ê'
                | 'Í'
                | 'Ó'
                | 'Ô'
                | 'Õ'
                | 'Ú'
        )
    })
}

fn starts_upper(word: &str) -> bool {
    word.chars().next().is_some_and(char::is_uppercase)
}

fn has_lower(word: &str) -> bool {
    word.chars().any(char::is_lowercase)
}

fn has_vowel_then_consonant_before_suffix(word: &str, suffix: &str) -> bool {
    let Some(stem) = word.strip_suffix(suffix) else {
        return false;
    };
    let mut saw_consonant = false;
    for ch in stem.chars().rev() {
        if !is_pt_vowel(ch) {
            saw_consonant = true;
        } else if saw_consonant {
            return true;
        }
    }
    false
}

/// Rule 2: Portuguese enclitic pronouns attached to a plausible verb stem.
fn is_portuguese_enclitic(left: &str, right: &str) -> bool {
    if right.is_empty() || !right.chars().all(char::is_lowercase) {
        return false;
    }
    let left_lower = left.to_lowercase();
    if left_lower == "há" && right == "de" {
        return true;
    }
    if !PT_CLITICS.contains(&right) {
        return false;
    }
    let left_chars = char_len(&left_lower);

    if matches!(right, "lo" | "la" | "los" | "las") {
        if left_lower
            .chars()
            .last()
            .is_some_and(|ch| matches!(ch, 'á' | 'ê' | 'í' | 'ô' | 'ú'))
        {
            return true;
        }
        if left_chars >= 4 && left_lower.ends_with("mo") {
            return true;
        }
        return PT_IR_LO_STEMS.contains(&left_lower.as_str());
    }

    if matches!(right, "no" | "na" | "nos" | "nas") {
        if left_lower.ends_with('m') || left_lower.ends_with("ão") || left_lower.ends_with("õe") {
            return true;
        }
        if right != "nos" {
            return false;
        }
    }

    if PT_SHORT_VERBS.contains(&left_lower.as_str()) {
        if (left_lower == "ver" && right == "me") || (left_lower == "ser" && right == "vos") {
            return false;
        }
        return true;
    }

    if left_lower.ends_with("am")
        || left_lower.ends_with("em")
        || left_lower.ends_with("êm")
        || left_lower.ends_with("ão")
        || left_lower.ends_with("õe")
    {
        return left_chars >= 3;
    }

    if left_lower.ends_with("ou")
        || left_lower.ends_with("eu")
        || left_lower.ends_with("iu")
        || left_lower.ends_with("ei")
        || left_lower.ends_with("oi")
        || left_lower.ends_with("ai")
    {
        if right == "se" && EN_DIPHTHONG_SE_STEMS.contains(&left_lower.as_str()) {
            return false;
        }
        return left_chars >= 4;
    }

    if matches!(right, "a" | "o" | "as" | "os") {
        if left_chars >= 3 && !has_graphic_accent(&left_lower) {
            if left_lower.ends_with('e') || left_lower.ends_with('a') {
                return true;
            }
            if left_lower.ends_with('o') && PT_FIRST_SG_O_VERBS.contains(&left_lower.as_str()) {
                return true;
            }
        }
        return false;
    }

    if matches!(right, "lhe" | "lhes") {
        if left_chars >= 3
            && left_lower
                .chars()
                .last()
                .is_some_and(|ch| matches!(ch, 'r' | 'z' | 's'))
        {
            return true;
        }
        if left_lower.ends_with("sse")
            || left_lower.ends_with("trouxe")
            || left_lower.ends_with("mos")
        {
            return true;
        }
        return false;
    }

    if matches!(right, "se" | "me" | "nos" | "vos") {
        let multi_ar_ir = left_chars >= 4
            && (has_vowel_then_consonant_before_suffix(&left_lower, "ar")
                || has_vowel_then_consonant_before_suffix(&left_lower, "ir"))
            && left_lower != "rehear"
            && !(right == "me" && matches!(left_lower.as_str(), "alar" | "char" | "fir"));
        if multi_ar_ir {
            return true;
        }
        if right == "se"
            && left_chars >= 4
            && has_vowel_then_consonant_before_suffix(&left_lower, "er")
            && ![
                "vers", "mers", "pers", "hor", "nur", "pur", "cur", "wor", "coar", "hoar", "endor",
                "remor", "hear",
            ]
            .iter()
            .any(|bad| {
                left_lower.ends_with(bad)
                    || left_lower
                        .strip_suffix("er")
                        .is_some_and(|s| s.ends_with(bad))
            })
        {
            return true;
        }
    }

    if matches!(right, "me" | "nos") && (left_lower.ends_with("sse") || left_lower == "trouxe") {
        return true;
    }

    if right == "se" && left_chars >= 4 && !has_graphic_accent(&left_lower) {
        if left_lower.ends_with('a')
            && !left_lower.ends_with("ea")
            && ![
                "ba", "ca", "fa", "ra", "purcha", "databa", "era", "aba", "enca", "pha", "phra",
            ]
            .iter()
            .any(|bad| left_lower == *bad || left_lower.ends_with(bad))
        {
            return true;
        }
        if left_lower.ends_with('e')
            && ![
                "the", "obe", "chine", "japane", "portugue", "dioce", "chee", "gee", "pre",
                "intere", "estre", "impa",
            ]
            .iter()
            .any(|bad| left_lower == *bad || left_lower.ends_with(bad))
        {
            return true;
        }
    }

    false
}

/// Rule 3: Unambiguous Portuguese/English prefixes, compounds, proper nouns, and acronyms.
fn is_preserved_compound(left: &str, right: &str) -> bool {
    if left.is_empty() || right.is_empty() {
        return false;
    }

    if left.chars().any(|c| c.is_ascii_digit()) || right.chars().any(|c| c.is_ascii_digit()) {
        return true;
    }

    let is_ascii_upper_2_5 =
        |s: &str| (2..=5).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_uppercase());
    let is_ascii_upper_2_3 =
        |s: &str| (2..=3).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_uppercase());
    if is_ascii_upper_2_5(left) && (is_ascii_upper_2_3(right) || ACRONYM_RIGHTS.contains(&right)) {
        return true;
    }

    let left_lower = left.to_lowercase();
    let right_lower = right.to_lowercase();
    let right_chars = char_len(&right_lower);

    if starts_upper(right) {
        if starts_upper(left) && has_lower(left) {
            return true;
        }
        if !starts_upper(left) && PROPER_COMPOUND_PREFIXES.contains(&left_lower.as_str()) {
            return true;
        }
    }

    if matches!(
        left_lower.as_str(),
        "recém" | "além" | "aquém" | "grão" | "grã"
    ) && right_chars >= 2
    {
        return true;
    }

    if matches!(left_lower.as_str(), "pré" | "pós" | "pró") && right_chars >= 3 {
        let combined = format!("{left_lower}{right_lower}");
        if !PT_SINGLE_TONIC_WORDS.contains(&combined.as_str()) {
            return true;
        }
    }

    if left_lower == "vice"
        && right_chars >= 3
        && !right_lower.starts_with("nt")
        && right_lower != "roy"
    {
        return true;
    }

    if left_lower == "sem"
        && right_chars >= 3
        && (right_lower == "par"
            || (!right_lower.starts_with('p')
                && !right_lower.starts_with('b')
                && !right_lower.starts_with("in")
                && !right_lower.starts_with("it")))
    {
        return true;
    }
    if left_lower == "bem" && right_chars >= 3 && !matches!(right_lower.as_str(), "ol" | "óis") {
        return true;
    }
    if left_lower == "mal" && MAL_COMPOUND_RIGHTS.contains(&right_lower.as_str()) {
        return true;
    }

    if matches!(left_lower.as_str(), "guarda" | "porta")
        && right_chars >= 2
        && !VERB_INFLECTION_SUFFIXES.contains(&right_lower.as_str())
    {
        return true;
    }

    if VOWEL_PREFIXES.contains(&left_lower.as_str()) && right_chars >= 3 {
        let prefix_end = left_lower.chars().last().and_then(base_vowel);
        let right_start = right_lower.chars().next().and_then(base_vowel);
        if right_lower.starts_with('h') || (prefix_end.is_some() && prefix_end == right_start) {
            return true;
        }
    }

    if left_lower == "ex" && EX_ROLE_NOUNS.contains(&right_lower.as_str()) {
        return true;
    }

    if left_lower == "self"
        && right_chars >= 3
        && !SELF_JOINED_EXCEPTIONS.contains(&right_lower.as_str())
    {
        return true;
    }
    if left_lower == "well"
        && right_chars >= 3
        && !WELL_JOINED_EXCEPTIONS.contains(&right_lower.as_str())
    {
        return true;
    }
    if left_lower == "cross"
        && right_chars >= 3
        && !CROSS_JOINED_EXCEPTIONS.contains(&right_lower.as_str())
    {
        return true;
    }
    if left_lower == "real" && REAL_COMPOUND_RIGHTS.contains(&right_lower.as_str()) {
        return true;
    }
    if left_lower == "co" && CO_COMPOUND_RIGHTS.contains(&right_lower.as_str()) {
        return true;
    }
    if left_lower == "mid" && MID_COMPOUND_RIGHTS.contains(&right_lower.as_str()) {
        return true;
    }
    if left_lower == "anti" && ANTI_COMPOUND_RIGHTS.contains(&right_lower.as_str()) {
        return true;
    }
    if left_lower == "non"
        && right_chars >= 4
        && !NON_JOINED_EXCEPTIONS.contains(&right_lower.as_str())
    {
        return true;
    }

    false
}

struct VocabularyOracle {
    joined: HashSet<String>,
    hyphenated: HashSet<String>,
}

fn build_vocabulary_oracle(context: Option<&str>) -> Option<VocabularyOracle> {
    let raw = context?.trim();
    if raw.is_empty() {
        return None;
    }
    let normalized = normalize_newlines(raw);
    let chars: Vec<(usize, char)> = normalized.char_indices().collect();
    let mut joined = HashSet::new();
    let mut hyphenated = HashSet::new();

    let mut idx = 0;
    while idx < chars.len() {
        if !is_word_char(chars[idx].1) {
            idx += 1;
            continue;
        }
        let start_idx = idx;
        let start_byte = chars[idx].0;
        while idx < chars.len() && is_word_char(chars[idx].1) {
            idx += 1;
        }
        let end_byte = if idx < chars.len() {
            chars[idx].0
        } else {
            normalized.len()
        };
        let token = &normalized[start_byte..end_byte];

        // Check if followed inline by a hard hyphen + another word on the same line.
        if idx + 1 < chars.len()
            && is_hard_hyphen_char(chars[idx].1)
            && is_word_char(chars[idx + 1].1)
        {
            let r_start = chars[idx + 1].0;
            let mut r_idx = idx + 1;
            while r_idx < chars.len() && is_word_char(chars[r_idx].1) {
                r_idx += 1;
            }
            let r_end = if r_idx < chars.len() {
                chars[r_idx].0
            } else {
                normalized.len()
            };
            let right_token = &normalized[r_start..r_end];
            hyphenated.insert(format!(
                "{}-{}",
                token.to_lowercase(),
                right_token.to_lowercase()
            ));
            // Advance to `idx + 1` so `B-C` in `A-B-C` is also indexed.
            idx += 1;
            continue;
        }

        let before_hyph = start_idx > 0 && is_hyphen_char(chars[start_idx - 1].1);
        let after_hyph = idx < chars.len() && is_hyphen_char(chars[idx].1);
        if !before_hyph && !after_hyph {
            joined.insert(token.to_lowercase());
        }
    }

    Some(VocabularyOracle { joined, hyphenated })
}

fn decide_line_break_hyphen(
    left: &str,
    hyphen: char,
    right: &str,
    oracle: Option<&VocabularyOracle>,
) -> String {
    if hyphen == SOFT_HYPHEN {
        return format!("{left}{right}");
    }
    if is_portuguese_enclitic(left, right) || is_preserved_compound(left, right) {
        return format!("{left}-{right}");
    }
    if let Some(oracle) = oracle {
        let joined_key = format!("{left}{right}").to_lowercase();
        let hyph_key = format!("{left}-{right}").to_lowercase();
        let has_joined = oracle.joined.contains(&joined_key);
        let has_hyph = oracle.hyphenated.contains(&hyph_key);
        if has_hyph && !has_joined {
            return format!("{left}-{right}");
        }
        if has_joined && !has_hyph {
            return format!("{left}{right}");
        }
    }
    format!("{left}{right}")
}

struct LineBreakMatch {
    start_byte: usize,
    end_byte: usize,
    left_end_byte: usize,
    hyphen: char,
    right_start_byte: usize,
}

fn find_first_line_break_hyphen(s: &str) -> Option<LineBreakMatch> {
    let chars: Vec<(usize, char)> = s.char_indices().collect();
    let byte_after = |idx: usize| -> usize {
        if idx < chars.len() {
            chars[idx].0
        } else {
            s.len()
        }
    };

    let mut i = 0;
    while i < chars.len() {
        if !is_word_char(chars[i].1) {
            i += 1;
            continue;
        }
        let start_idx = i;
        while i < chars.len() && is_word_char(chars[i].1) {
            i += 1;
        }
        if i >= chars.len() || !is_hyphen_char(chars[i].1) {
            continue;
        }
        let left_end_byte = chars[i].0;
        let hyphen = chars[i].1;
        let mut k = i + 1;
        while k < chars.len() && matches!(chars[k].1, ' ' | '\t') {
            k += 1;
        }
        if k >= chars.len() || chars[k].1 != '\n' {
            continue;
        }
        k += 1;
        while k < chars.len() && matches!(chars[k].1, ' ' | '\t') {
            k += 1;
        }
        if k >= chars.len() || !is_word_char(chars[k].1) {
            continue;
        }
        let right_start_byte = chars[k].0;
        while k < chars.len() && is_word_char(chars[k].1) {
            k += 1;
        }
        return Some(LineBreakMatch {
            start_byte: chars[start_idx].0,
            end_byte: byte_after(k),
            left_end_byte,
            hyphen,
            right_start_byte,
        });
    }
    None
}

fn strip_inline_soft_hyphens(s: &str) -> String {
    if !s.contains(SOFT_HYPHEN) {
        return s.to_owned();
    }
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    for (idx, &ch) in chars.iter().enumerate() {
        if ch == SOFT_HYPHEN
            && idx > 0
            && idx + 1 < chars.len()
            && (chars[idx - 1].is_alphabetic() || is_combining_mark(chars[idx - 1]))
            && (chars[idx + 1].is_alphabetic() || is_combining_mark(chars[idx + 1]))
        {
            continue;
        }
        out.push(ch);
    }
    out
}

fn collapse_single_line_breaks(s: &str) -> String {
    let trimmed = s.trim_matches('\n');
    if !trimmed.contains('\n') {
        return trimmed.to_owned();
    }
    // Cleanly collapse `[ \t]*\n[ \t]*` to a single `' '`.
    let lines: Vec<&str> = trimmed.split('\n').collect();
    let mut joined = String::with_capacity(trimmed.len());
    for (idx, line) in lines.iter().enumerate() {
        let piece = if idx == 0 {
            line.trim_end_matches([' ', '\t'])
        } else if idx + 1 == lines.len() {
            line.trim_start_matches([' ', '\t'])
        } else {
            line.trim_matches([' ', '\t'])
        };
        if idx > 0 {
            joined.push(' ');
        }
        joined.push_str(piece);
    }
    joined
}

fn dehyphenate_paragraph(paragraph: &str, oracle: Option<&VocabularyOracle>) -> String {
    let mut current = paragraph.to_owned();
    for _ in 0..1024 {
        let Some(m) = find_first_line_break_hyphen(&current) else {
            break;
        };
        let replacement = decide_line_break_hyphen(
            &current[m.start_byte..m.left_end_byte],
            m.hyphen,
            &current[m.right_start_byte..m.end_byte],
            oracle,
        );
        current.replace_range(m.start_byte..m.end_byte, &replacement);
    }
    let without_soft = strip_inline_soft_hyphens(&current);
    collapse_single_line_breaks(&without_soft)
}

fn normalize_newlines(text: &str) -> String {
    if !text.contains('\r') {
        return text.to_owned();
    }
    text.replace("\r\n", "\n").replace('\r', "\n")
}

fn split_paragraphs(normalized: &str) -> Vec<&str> {
    let bytes = normalized.as_bytes();
    let mut paragraphs = Vec::new();
    let mut last = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\n' {
            i += 1;
            continue;
        }
        let mut k = i + 1;
        while k < bytes.len() && matches!(bytes[k], b' ' | b'\t') {
            k += 1;
        }
        if k < bytes.len() && bytes[k] == b'\n' {
            let mut end = k + 1;
            loop {
                let mut probe = end;
                while probe < bytes.len() && matches!(bytes[probe], b' ' | b'\t') {
                    probe += 1;
                }
                if probe < bytes.len() && bytes[probe] == b'\n' {
                    end = probe + 1;
                } else {
                    break;
                }
            }
            paragraphs.push(&normalized[last..i]);
            last = end;
            i = end;
        } else {
            i += 1;
        }
    }
    paragraphs.push(&normalized[last..]);
    paragraphs
}

/// Dehyphenates multi-line text while preserving `\n\n` paragraph breaks and joining normal line
/// breaks with a single space.
pub fn dehyphenate(text: &str, context: Option<&str>) -> String {
    if text.is_empty() {
        return String::new();
    }
    let normalized = normalize_newlines(text);
    if !normalized.contains('\n') && !normalized.contains(SOFT_HYPHEN) {
        return text.to_owned();
    }
    let oracle = build_vocabulary_oracle(context);
    split_paragraphs(&normalized)
        .into_iter()
        .map(|para| dehyphenate_paragraph(para, oracle.as_ref()))
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Dehyphenates text and normalizes whitespace to a single-line annotation quote.
pub fn dehyphenate_quote(text: &str, context: Option<&str>) -> String {
    dehyphenate(text, context)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_mid_word_splits_in_portuguese_and_english() {
        assert_eq!(dehyphenate("primi-\ntivos dias", None), "primitivos dias");
        assert_eq!(
            dehyphenate("expli-\ncação detalhada", None),
            "explicação detalhada"
        );
        assert_eq!(
            dehyphenate("ex-\nplicação detalhada", None),
            "explicação detalhada"
        );
        assert_eq!(dehyphenate("algo-\nrithm design", None), "algorithm design");
        assert_eq!(dehyphenate("pró-\nximo capítulo", None), "próximo capítulo");
    }

    #[test]
    fn strips_soft_hyphens_and_handles_unicode_hyphens() {
        assert_eq!(
            dehyphenate("primi\u{00AD}\ntivos dias", None),
            "primitivos dias"
        );
        assert_eq!(dehyphenate("deixe\u{00AD}\na", None), "deixea");
        assert_eq!(
            dehyphenate("primi\u{2010}\ntivos dias", None),
            "primitivos dias"
        );
        assert_eq!(dehyphenate("guarda\u{2010}\nchuva", None), "guarda-chuva");
        assert_eq!(dehyphenate("TCP\u{2011}\nIP", None), "TCP-IP");
        assert_eq!(
            dehyphenate("primi-  \t\n  \ttivos dias", None),
            "primitivos dias"
        );
    }

    #[test]
    fn preserves_portuguese_enclitics_and_joins_ordinary_words() {
        assert_eq!(dehyphenate("deixe-\na ir", None), "deixe-a ir");
        assert_eq!(dehyphenate("fazê-\nlo agora", None), "fazê-lo agora");
        assert_eq!(
            dehyphenate("tornou-\nse evidente", None),
            "tornou-se evidente"
        );
        assert_eq!(dehyphenate("dê-\nlhe tempo", None), "dê-lhe tempo");
        assert_eq!(dehyphenate("viram-\nno ontem", None), "viram-no ontem");

        assert_eq!(dehyphenate("par-\nte do livro", None), "parte do livro");
        assert_eq!(dehyphenate("me-\nnos tempo", None), "menos tempo");
        assert_eq!(
            dehyphenate("deta-\nlhe importante", None),
            "detalhe importante"
        );
        assert_eq!(
            dehyphenate("hou-\nse on the hill", None),
            "house on the hill"
        );
    }

    #[test]
    fn preserves_compound_prefixes_proper_nouns_and_acronyms() {
        assert_eq!(dehyphenate("guarda-\nchuva", None), "guarda-chuva");
        assert_eq!(dehyphenate("micro-\nondas", None), "micro-ondas");
        assert_eq!(dehyphenate("real-\ntime", None), "real-time");
        assert_eq!(dehyphenate("self-\ncontained", None), "self-contained");
        assert_eq!(dehyphenate("São-\nPaulo", None), "São-Paulo");
        assert_eq!(dehyphenate("TCP-\nIP", None), "TCP-IP");
        assert_eq!(dehyphenate("ex-\npresidente", None), "ex-presidente");
    }

    #[test]
    fn uses_book_local_vocabulary_oracle_and_preserves_paragraphs() {
        let ctx = "O arco-íris apareceu no céu. O know-how técnico contou.";
        assert_eq!(
            dehyphenate("um arco-\níris e know-\nhow", Some(ctx)),
            "um arco-íris e know-how"
        );
        assert_eq!(
            dehyphenate(
                "Primeiro nos primi-\ntivos dias\nda arte.\n\nSegundo com guarda-\nchuva.",
                None
            ),
            "Primeiro nos primitivos dias da arte.\n\nSegundo com guarda-chuva."
        );
        assert_eq!(
            dehyphenate_quote(
                "Primeiro nos primi-\ntivos dias.\n\nSegundo deixe-\na.",
                None
            ),
            "Primeiro nos primitivos dias. Segundo deixe-a."
        );
    }
}
