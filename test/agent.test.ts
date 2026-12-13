import { describe, expect, it } from 'vitest';
import { connect, mockFetch, requestOf } from './helpers.js';

const prepareBody = {
  sessionId: 'sess_1',
  sourceLanguage: 'en',
  tone: { summary: 'Friendly and short.', rules: ['Use informal "du" in German.'] },
  glossary: [
    { term: 'LocIn', doNotTranslate: true, translations: {} },
    { term: 'cart', doNotTranslate: false, translations: { de: 'Warenkorb' } },
  ],
  instructions: 'Keep every ⟦n⟧ token exactly once.',
  items: [
    {
      stringId: 11,
      key: 'cart.items',
      sourceText: 'You have {{count}} items in your cart',
      maskedText: 'You have ⟦0⟧ items in your cart',
      placeholders: ['{{count}}'],
      maxLength: 40,
      context: 'Cart badge',
      languages: ['de', 'fr'],
    },
    { stringId: 12, key: 'nav.home', sourceText: 'Home', maskedText: 'Home', placeholders: [], maxLength: null, context: null, languages: ['de'] },
  ],
  remaining: 7,
};

describe('prepare_translation', () => {
  it('posts the request and returns shared context once plus one line per item', async () => {
    const f = mockFetch({ status: 201, body: prepareBody });
    const { call } = await connect(f);
    const res = await call('prepare_translation', { projectId: 5, languages: ['de', 'fr'], fileNames: ['common'], limit: 50 });
    expect(res.isError).toBe(false);

    const r = requestOf(f);
    expect(r.method).toBe('POST');
    expect(r.url).toBe('https://api.test/api/v1/projects/5/agent/prepare');
    expect(r.body).toEqual({ languages: ['de', 'fr'], fileNames: ['common'], limit: 50 });

    expect(res.text).toContain('sessionId: sess_1');
    expect(res.text).toContain('remaining after these: 7');
    expect(res.text).toContain('Keep every ⟦n⟧ token exactly once.');
    expect(res.text).toContain('Tone: Friendly and short.');
    expect(res.text).toContain('- LocIn (do not translate)');
    expect(res.text).toContain('- cart -> de: Warenkorb');
    expect(res.text).toContain(
      '{"stringId":11,"key":"cart.items","maskedText":"You have ⟦0⟧ items in your cart","placeholders":["{{count}}"],"maxLength":40,"context":"Cart badge","languages":["de","fr"]}',
    );
    // Empty and null fields are left out to save context.
    expect(res.text).toContain('{"stringId":12,"key":"nav.home","maskedText":"Home","languages":["de"]}');
    expect(res.text).not.toContain('sourceText');
    expect(res.text).toContain('call prepare_translation again: 7 more');
  });

  it('says when there is nothing left to translate', async () => {
    const { call } = await connect(mockFetch({ body: { ...prepareBody, items: [], remaining: 0 } }));
    const res = await call('prepare_translation', { projectId: 5, languages: ['de'] });
    expect(res.isError).toBe(false);
    expect(res.text).toContain('Nothing to translate');
    expect(res.text).not.toContain('Instructions');
  });

  it('accepts a { data } envelope', async () => {
    const { call } = await connect(mockFetch({ body: { data: prepareBody } }));
    const res = await call('prepare_translation', { projectId: 5, languages: ['de'] });
    expect(res.text).toContain('sessionId: sess_1');
  });

  it('rejects an unsupported language before calling LocIn', async () => {
    const f = mockFetch();
    const { call } = await connect(f);
    const res = await call('prepare_translation', { projectId: 5, languages: ['xx'] });
    expect(res.isError).toBe(true);
    expect(f).not.toHaveBeenCalled();
  });
});

describe('submit_translations', () => {
  const submitBody = {
    jobId: 'job_9',
    accepted: [
      { stringId: 11, language: 'de', warnings: [] },
      { stringId: 12, language: 'de', warnings: [{ code: 'length', severity: 'warning', message: 'Close to maxLength (38/40).' }] },
    ],
    rejected: [
      { stringId: 11, language: 'fr', issues: [{ code: 'placeholder_missing', severity: 'error', message: '⟦0⟧ is missing.' }] },
    ],
    summary: { accepted: 2, rejected: 1, warnings: 1 },
  };

  it('posts translations with model and agent, and returns only the summary, rejections and warnings', async () => {
    const f = mockFetch({ status: 201, body: submitBody });
    const { call } = await connect(f);
    const translations = [
      { stringId: 11, language: 'de', text: 'Du hast ⟦0⟧ Artikel im Warenkorb' },
      { stringId: 12, language: 'de', text: 'Startseite' },
      { stringId: 11, language: 'fr', text: 'Vous avez des articles' },
    ];
    const res = await call('submit_translations', { projectId: 5, sessionId: 'sess_1', agent: 'claude-code', model: 'claude-x', translations });
    expect(res.isError).toBe(false);

    const r = requestOf(f);
    expect(r.url).toBe('https://api.test/api/v1/projects/5/agent/submit');
    expect(r.body).toEqual({ sessionId: 'sess_1', agent: 'claude-code', model: 'claude-x', translations });

    expect(res.text).toContain('Stored 2 translation(s), rejected 1, 1 warning(s). Job job_9.');
    expect(res.text).toContain('- string 11 [fr]: placeholder_missing: ⟦0⟧ is missing.');
    expect(res.text).toContain('- string 12 [de]: length: Close to maxLength (38/40).');
    expect(res.text).not.toContain('string 11 [de]');
    expect(res.text).toContain('resubmit the fixed rejected items');
  });

  it('tells the agent to continue when nothing was rejected', async () => {
    const { call } = await connect(
      mockFetch({ body: { jobId: 'j', accepted: [{ stringId: 1, language: 'de', warnings: [] }], rejected: [], summary: { accepted: 1, rejected: 0, warnings: 0 } } }),
    );
    const res = await call('submit_translations', { projectId: 5, translations: [{ stringId: 1, language: 'de', text: 'Hallo' }] });
    expect(res.text).toContain('Stored 1 translation(s), rejected 0');
    expect(res.text).not.toContain('Rejected');
    expect(res.text).toContain('otherwise you are done');
  });

  it('refuses an empty list and more than 500 translations', async () => {
    const f = mockFetch();
    const { call } = await connect(f);
    expect((await call('submit_translations', { projectId: 5, translations: [] })).isError).toBe(true);
    const many = Array.from({ length: 501 }, (_, i) => ({ stringId: i + 1, language: 'de', text: 'x' }));
    expect((await call('submit_translations', { projectId: 5, translations: many })).isError).toBe(true);
    expect(f).not.toHaveBeenCalled();
  });

  it('explains a 400 from LocIn', async () => {
    const { call } = await connect(mockFetch({ status: 400, body: { message: ['Unknown sessionId'], statusCode: 400 } }));
    const res = await call('submit_translations', { projectId: 5, sessionId: 'nope', translations: [{ stringId: 1, language: 'de', text: 'x' }] });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('LocIn rejected the request (400): Unknown sessionId');
  });
});

describe('tool descriptions', () => {
  it('teach the loop', async () => {
    const { client } = await connect(mockFetch());
    const { tools } = await client.listTools();
    const prep = tools.find((t) => t.name === 'prepare_translation')!;
    const sub = tools.find((t) => t.name === 'submit_translations')!;
    expect(prep.description).toMatch(/⟦n⟧ token exactly once/);
    expect(prep.description).toMatch(/plural categories/);
    expect(prep.description).toMatch(/at most 200 per call/);
    expect(prep.description).toMatch(/remaining > 0/);
    expect(prep.description).toMatch(/no translation credits/);
    expect(sub.description).toMatch(/at most 200 translations per call/);
    expect(JSON.stringify(sub.inputSchema)).toMatch(/Your own model id/);
    expect(JSON.stringify(sub.inputSchema)).toMatch(/Your client name/);
  });
});

describe('translate-with-my-agent prompt', () => {
  it('is listed with its arguments', async () => {
    const { client } = await connect(mockFetch());
    const { prompts } = await client.listPrompts();
    const p = prompts.find((x) => x.name === 'translate-with-my-agent');
    expect(p).toBeDefined();
    expect(p!.arguments?.map((a) => [a.name, a.required ?? false])).toEqual([
      ['languages', true],
      ['fileNames', false],
      ['projectId', false],
    ]);
  });

  it('instructs the loop for the given languages and files', async () => {
    const { client } = await connect(mockFetch());
    const res = await client.getPrompt({ name: 'translate-with-my-agent', arguments: { languages: 'de, fr', fileNames: 'common' } });
    const msg = res.messages[0]!;
    expect(msg.role).toBe('user');
    const text = msg.content.type === 'text' ? msg.content.text : '';
    expect(text).toContain('into de, fr');
    expect(text).toContain('Only the files common.');
    expect(text).toContain('prepare_translation with languages ["de","fr"] and fileNames ["common"]');
    expect(text).toContain('submit_translations');
    expect(text).toContain('remaining > 0');
    expect(text).toContain('list_projects');
  });

  it('uses a given project id', async () => {
    const { client } = await connect(mockFetch());
    const res = await client.getPrompt({ name: 'translate-with-my-agent', arguments: { languages: 'ja', projectId: '42' } });
    const text = res.messages[0]!.content.type === 'text' ? (res.messages[0]!.content as { text: string }).text : '';
    expect(text).toContain('project 42');
    expect(text).not.toContain('list_projects');
  });
});
