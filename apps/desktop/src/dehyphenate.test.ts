import { describe, expect, it } from 'vitest';
import { dehyphenate, dehyphenateQuote } from './dehyphenate';

describe('smart offline dehyphenation', () => {
  it('joins mid-word line-break splits in Portuguese and English', () => {
    expect(dehyphenate('primi-\ntivos dias')).toBe('primitivos dias');
    expect(dehyphenate('expli-\ncação detalhada')).toBe('explicação detalhada');
    expect(dehyphenate('ex-\nplicação detalhada')).toBe('explicação detalhada');
    expect(dehyphenate('algo-\nrithm design')).toBe('algorithm design');
    expect(dehyphenate('pró-\nximo capítulo')).toBe('próximo capítulo');
    expect(dehyphenate('micro-\nscópio óptico')).toBe('microscópio óptico');
    expect(dehyphenate('auto-\nmóvel antigo')).toBe('automóvel antigo');
  });

  it('always strips soft hyphens (Rule 1) across line breaks and inline', () => {
    expect(dehyphenate('primi\u00AD\ntivos dias')).toBe('primitivos dias');
    expect(dehyphenate('deixe\u00AD\na')).toBe('deixea');
    expect(dehyphenate('extra\u00ADordinário')).toBe('extraordinário');
  });

  it('handles Unicode hyphen (U+2010), non-breaking hyphen (U+2011), and horizontal whitespace', () => {
    expect(dehyphenate('primi\u2010\ntivos dias')).toBe('primitivos dias');
    expect(dehyphenate('primi-  \t\n  \ttivos dias')).toBe('primitivos dias');
    expect(dehyphenate('guarda\u2010\nchuva')).toBe('guarda-chuva');
    expect(dehyphenate('TCP\u2011\nIP')).toBe('TCP-IP');
  });

  it('preserves Portuguese enclitic hyphens (Rule 2) without breaking ordinary words', () => {
    expect(dehyphenate('deixe-\na ir')).toBe('deixe-a ir');
    expect(dehyphenate('fazê-\nlo agora')).toBe('fazê-lo agora');
    expect(dehyphenate('tornou-\nse evidente')).toBe('tornou-se evidente');
    expect(dehyphenate('dê-\nlhe tempo')).toBe('dê-lhe tempo');
    expect(dehyphenate('viram-\nno ontem')).toBe('viram-no ontem');
    expect(dehyphenate('lembrar-\nme disso')).toBe('lembrar-me disso');
    expect(dehyphenate('trata-\nse de um caso')).toBe('trata-se de um caso');

    // Ordinary non-clitic words sharing final syllables must still join cleanly:
    expect(dehyphenate('par-\nte do livro')).toBe('parte do livro');
    expect(dehyphenate('me-\nnos tempo')).toBe('menos tempo');
    expect(dehyphenate('deta-\nlhe importante')).toBe('detalhe importante');
    expect(dehyphenate('pe-\nlo caminho')).toBe('pelo caminho');
    expect(dehyphenate('hou-\nse on the hill')).toBe('house on the hill');
  });

  it('preserves Portuguese and English prefix/compound hyphens, proper nouns, and acronyms (Rule 3)', () => {
    expect(dehyphenate('guarda-\nchuva aberto')).toBe('guarda-chuva aberto');
    expect(dehyphenate('porta-\nvoz oficial')).toBe('porta-voz oficial');
    expect(dehyphenate('micro-\nondas novo')).toBe('micro-ondas novo');
    expect(dehyphenate('auto-\nobservação e auto-\nhipnose')).toBe(
      'auto-observação e auto-hipnose',
    );
    expect(dehyphenate('contra-\nataque rápido')).toBe('contra-ataque rápido');
    expect(dehyphenate('ex-\npresidente da república')).toBe('ex-presidente da república');
    expect(dehyphenate('vice-\npresidente eleito')).toBe('vice-presidente eleito');
    expect(dehyphenate('pré-\nescolar e pós-\ngraduação')).toBe('pré-escolar e pós-graduação');
    expect(dehyphenate('recém-\nnascido')).toBe('recém-nascido');
    expect(dehyphenate('além-\nmar e sem-\nterra')).toBe('além-mar e sem-terra');
    expect(dehyphenate('bem-\nestar e mal-\nhumorado')).toBe('bem-estar e mal-humorado');
    expect(dehyphenate('real-\ntime rendering')).toBe('real-time rendering');
    expect(dehyphenate('self-\ncontained module')).toBe('self-contained module');
    expect(dehyphenate('well-\nknown and non-\ntrivial')).toBe('well-known and non-trivial');
    expect(dehyphenate('cross-\nplatform co-\nauthor')).toBe('cross-platform co-author');
    expect(dehyphenate('mid-\ncentury anti-\naircraft')).toBe('mid-century anti-aircraft');
    expect(dehyphenate('São-\nPaulo')).toBe('São-Paulo');
    expect(dehyphenate('TCP-\nIP and UTF-\n8')).toBe('TCP-IP and UTF-8');
  });

  it('uses the book-local vocabulary oracle when attested in surrounding context (Rule 4)', () => {
    const contextWithCompound =
      'O arco-íris apareceu depois da chuva. O know-how técnico era essencial.';
    expect(dehyphenate('Vimos um arco-\níris lindo e muito know-\nhow.', contextWithCompound)).toBe(
      'Vimos um arco-íris lindo e muito know-how.',
    );

    const contextWithJoined = 'Nos tempos primitivos da imprensa, os algoritmos eram manuais.';
    expect(dehyphenate('Nos primi-\ntivos dias', contextWithJoined)).toBe('Nos primitivos dias');
  });

  it('joins normal non-hyphenated line breaks with one space and preserves multi-paragraph breaks', () => {
    expect(dehyphenate('Era uma vez um leitor\nque marcava tudo')).toBe(
      'Era uma vez um leitor que marcava tudo',
    );
    expect(dehyphenate('marcava tudo\n\nna')).toBe('marcava tudo\n\nna');
    expect(
      dehyphenate(
        'Primeiro parágrafo nos primi-\ntivos dias\nda imprensa.\n\nSegundo parágrafo com guarda-\nchuva e real-\ntime.',
      ),
    ).toBe(
      'Primeiro parágrafo nos primitivos dias da imprensa.\n\nSegundo parágrafo com guarda-chuva e real-time.',
    );
    expect(
      dehyphenateQuote('Primeiro parágrafo nos primi-\ntivos dias.\n\nSegundo com deixe-\na.'),
    ).toBe('Primeiro parágrafo nos primitivos dias. Segundo com deixe-a.');
  });
});
