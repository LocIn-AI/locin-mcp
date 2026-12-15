import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { connect, mockFetch, requestOf } from './helpers.js';

const DOC = '3f0c1c0e-8f5e-4b63-9a55-2f3f8a8f3c11';
const JOB = '7b0f8f7e-52a1-4f43-9a8e-0d3a4d5c6b7a';

describe('improve_translations', () => {
  it('improves one string in one language at once and returns before and after', async () => {
    const f = mockFetch({ status: 201, body: { stringId: 7, language: 'de', previous: 'Startseite', translation: 'Start', status: 'improved' } });
    const { call } = await connect(f);
    const res = await call('improve_translations', { projectId: 3, stringIds: [7], languages: ['de'], instruction: 'shorter' });
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text).translation).toBe('Start');
    const r = requestOf(f);
    expect(r.url).toBe('https://api.test/api/v1/translate/improve');
    expect(r.body).toEqual({ projectId: 3, stringId: 7, language: 'de', instruction: 'shorter' });
  });

  it('starts a job for several translations and waits for it', async () => {
    const f = mockFetch({ status: 201, body: { jobId: JOB } }, { body: { id: JOB, status: 'completed', progress: { current: 4, total: 4 } } });
    const { call } = await connect(f);
    const res = await call('improve_translations', { projectId: 3, stringIds: [7, 8], languages: ['de', 'fr'] });
    expect(res.isError).toBe(false);
    expect(requestOf(f).url).toBe('https://api.test/api/v1/translate/improve/batch');
    expect(requestOf(f).body).toEqual({ projectId: 3, stringIds: [7, 8], languages: ['de', 'fr'] });
    expect(requestOf(f, 1).url).toBe(`https://api.test/api/v1/jobs/${JOB}`);
    expect(JSON.parse(res.text)).toMatchObject({ jobId: JOB, status: 'completed', note: expect.stringContaining('list_strings') });
  });

  it('passes on the free daily limit (403) as an error to tell the user', async () => {
    const { call } = await connect(
      mockFetch({ status: 403, body: { message: 'Free plan includes 20 improvements a day. Upgrade for unlimited.', statusCode: 403 } }),
    );
    const res = await call('improve_translations', { projectId: 3, stringIds: [7, 8], languages: ['de'] });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Free plan includes 20 improvements a day');
  });
});

describe('learn_writing_style', () => {
  const text = 'I keep things short and plain, and I never open with a greeting. '.repeat(5);
  const patch = { writing_style: { voice: 'plain' }, formality: { level: 'casual' } };

  it('returns the patch without saving by default', async () => {
    const f = mockFetch({ status: 201, body: { patch, analyzedChars: text.length } });
    const { call } = await connect(f);
    const res = await call('learn_writing_style', { projectId: 3, text });
    expect(res.isError).toBe(false);
    expect(f).toHaveBeenCalledTimes(1);
    expect(requestOf(f).url).toBe('https://api.test/api/v1/tone-profile/3/learn-from-writing');
    expect(JSON.parse(res.text)).toMatchObject({ patch, applied: false });
  });

  it('with apply merges the patch into the tone profile', async () => {
    const f = mockFetch({ status: 201, body: { patch, analyzedChars: text.length } }, { body: {} });
    const { call } = await connect(f);
    const res = await call('learn_writing_style', { projectId: 3, text, apply: true });
    expect(JSON.parse(res.text).applied).toBe(true);
    const r = requestOf(f, 1);
    expect(r.method).toBe('PATCH');
    expect(r.url).toBe('https://api.test/api/v1/tone-profile/3');
    expect(r.body).toEqual({ profile: patch });
  });
});

describe('documents', () => {
  const doc = { id: DOC, filename: 'paper.md', academic: true, wordCount: 2, total: 1, jobs: [{ language: 'de', current: 0, status: 'pending', credits: 1 }] };

  it('translate_document uploads the file as multipart with languages and academic', async () => {
    const f = mockFetch({ status: 202, body: doc });
    const { call } = await connect(f);
    const res = await call('translate_document', {
      projectId: 3,
      contentBase64: Buffer.from('# Hello world').toString('base64'),
      filename: 'paper.md',
      languages: ['de', 'fr'],
      academic: true,
    });
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text).id).toBe(DOC);
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toBe('https://api.test/api/v1/projects/3/documents');
    expect((init!.headers as Record<string, string>)['Content-Type']).toBeUndefined();
    const form = init!.body as FormData;
    expect(form.get('languages')).toBe('de,fr');
    expect(form.get('academic')).toBe('true');
    const file = form.get('file') as File;
    expect(file.name).toBe('paper.md');
    expect(await file.text()).toBe('# Hello world');
  });

  it('translate_document reads a local path and refuses a relative one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'locin-mcp-'));
    writeFileSync(join(dir, 'notes.txt'), 'Hello');
    const f = mockFetch({ status: 202, body: doc });
    const { call } = await connect(f);
    expect((await call('translate_document', { projectId: 3, path: join(dir, 'notes.txt'), languages: ['de'] })).isError).toBe(false);
    expect(((f.mock.calls[0]![1]!.body as FormData).get('file') as File).name).toBe('notes.txt');
    const bad = await call('translate_document', { projectId: 3, path: 'notes.txt', languages: ['de'] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('must be absolute');
  });

  it('document_status reads one document, or lists them without an id', async () => {
    const f = mockFetch({ body: doc }, { body: { wordsPerCredit: 250, documents: [doc] } });
    const { call } = await connect(f);
    await call('document_status', { projectId: 3, documentId: DOC });
    await call('document_status', { projectId: 3 });
    expect(requestOf(f).url).toBe(`https://api.test/api/v1/projects/3/documents/${DOC}`);
    expect(requestOf(f, 1).url).toBe('https://api.test/api/v1/projects/3/documents');
  });

  it('download_document returns text inline, or writes into outputDir under the base name only', async () => {
    const reply = {
      body: '# Hallo Welt',
      headers: { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': 'attachment; filename="../paper.de.md"' },
    };
    const f = mockFetch(reply, reply, reply);
    const { call } = await connect(f);
    const inline = await call('download_document', { projectId: 3, documentId: DOC, language: 'de' });
    expect(JSON.parse(inline.text)).toMatchObject({ filename: 'paper.de.md', content: '# Hallo Welt', truncated: false });
    expect(requestOf(f).url).toBe(`https://api.test/api/v1/projects/3/documents/${DOC}/download/de`);

    const dir = mkdtempSync(join(tmpdir(), 'locin-mcp-'));
    const written = await call('download_document', { projectId: 3, documentId: DOC, language: 'de', outputDir: dir });
    expect(JSON.parse(written.text).written).toBe(join(dir, 'paper.de.md'));
    expect(readFileSync(join(dir, 'paper.de.md'), 'utf8')).toBe('# Hallo Welt');

    const again = await call('download_document', { projectId: 3, documentId: DOC, language: 'de', outputDir: dir });
    expect(again.isError).toBe(true);
    expect(again.text).toContain('already exists');
  });

  it('download_document asks for outputDir when the file is not text', async () => {
    const { call } = await connect(
      mockFetch({ body: new Uint8Array([0x50, 0x4b, 3, 4]), headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' } }),
    );
    const res = await call('download_document', { projectId: 3, documentId: DOC, language: 'de' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('pass outputDir');
  });
});
