import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { ToolInputError } from '../errors.js';
import { language, projectId, readOnly, safe, type ToolContext } from './shared.js';

/** The upload route's limit. */
const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
const TRANSFER_TIMEOUT_MS = 120_000;
const documentId = z.guid().describe('Document ID (UUID) returned by translate_document.');

export function registerDocumentTools({ server, client }: ToolContext) {
  server.registerTool(
    'translate_document',
    {
      title: 'Translate a document',
      description:
        'Upload a whole document and queue its translation: DOCX, Markdown, TXT, plain TeX or a text PDF, up to ' +
        '5 MB. The layout is kept; a PDF comes back as Markdown. Give a local path, or contentBase64 with a ' +
        'filename (the extension decides the format). academic: true uses formal language and keeps citations, ' +
        'math and references as they are. Returns at once with the document id and one job per language; poll ' +
        'document_status, then fetch each language with download_document. Costs credits by word count per ' +
        'language (the credits field of each job); over-limit requests fail with 403. The file is sent to LocIn. ' +
        'Rate limit: 2 calls a second, 20 a minute. Calls POST /projects/:id/documents. Scopes: upload, translate.',
      inputSchema: {
        projectId,
        path: z.string().optional().describe('Absolute path of the local document.'),
        contentBase64: z.string().optional().describe('The file bytes as base64, when there is no file on disk.'),
        filename: z.string().optional().describe('File name with extension, e.g. "paper.docx". Required with contentBase64.'),
        languages: z.array(language).min(1).describe('Target languages.'),
        academic: z.boolean().default(false),
      },
      annotations: { title: 'Translate a document', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    safe(
      async (args: {
        projectId: number;
        path?: string;
        contentBase64?: string;
        filename?: string;
        languages: string[];
        academic: boolean;
      }) => {
        if ((args.path === undefined) === (args.contentBase64 === undefined)) {
          throw new ToolInputError('Give exactly one of path or contentBase64.');
        }
        let bytes: Buffer;
        let filename = args.filename;
        if (args.path !== undefined) {
          if (!isAbsolute(args.path)) throw new ToolInputError(`path must be absolute, got "${args.path}".`);
          const info = await stat(args.path).catch(() => null);
          if (!info?.isFile()) throw new ToolInputError(`No file at ${args.path}.`);
          if (info.size > MAX_DOCUMENT_BYTES) throw new ToolInputError(`${args.path} is larger than 5 MB.`);
          bytes = await readFile(args.path);
          filename ??= basename(args.path);
        } else {
          if (!filename) throw new ToolInputError('filename is required with contentBase64, e.g. "paper.docx".');
          bytes = Buffer.from(args.contentBase64!, 'base64');
          if (bytes.length > MAX_DOCUMENT_BYTES) throw new ToolInputError('The document is larger than 5 MB.');
        }
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(bytes)]), filename);
        form.append('languages', args.languages.join(','));
        if (args.academic) form.append('academic', 'true');
        const doc = await client.post<Record<string, unknown>>(`/projects/${args.projectId}/documents`, {
          form,
          timeoutMs: TRANSFER_TIMEOUT_MS,
        });
        return { ...doc, note: 'Queued. Call document_status with this id until every job is completed or failed.' };
      },
    ),
  );

  server.registerTool(
    'document_status',
    {
      title: 'Document status',
      description:
        'Progress of a document translation: one job per language with status (pending, processing, completed, ' +
        'failed) and current out of the document\'s total segments. Without documentId, lists the 50 latest ' +
        'documents of the project. Calls GET /projects/:id/documents/:documentId or GET /projects/:id/documents. ' +
        'Scope: jobs:read.',
      inputSchema: { projectId, documentId: documentId.optional() },
      annotations: { title: 'Document status', ...readOnly },
    },
    safe(async (args: { projectId: number; documentId?: string }) =>
      client.get(`/projects/${args.projectId}/documents${args.documentId ? `/${args.documentId}` : ''}`),
    ),
  );

  server.registerTool(
    'download_document',
    {
      title: 'Download translated document',
      description:
        'Get one finished translation of a document, in the source format (Markdown for a PDF), named like ' +
        '"paper.de.docx". With outputDir (an absolute path) the file is written there and its path returned; an ' +
        'existing file is not replaced unless overwrite is true. Without outputDir, text formats are returned ' +
        'inline (cut off past maxInlineBytes); a DOCX needs outputDir. The language must be completed in ' +
        'document_status. Calls GET /projects/:id/documents/:documentId/download/:language. Scope: export.',
      inputSchema: {
        projectId,
        documentId,
        language,
        outputDir: z.string().optional().describe('Absolute directory to write the file into.'),
        overwrite: z.boolean().default(false).describe('Replace the file if it already exists in outputDir.'),
        maxInlineBytes: z.number().int().min(1000).max(1_000_000).default(100_000),
      },
      annotations: { title: 'Download translated document', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    safe(
      async (args: {
        projectId: number;
        documentId: string;
        language: string;
        outputDir?: string;
        overwrite: boolean;
        maxInlineBytes: number;
      }) => {
        if (args.outputDir !== undefined && !isAbsolute(args.outputDir)) {
          throw new ToolInputError(`outputDir must be an absolute path, got "${args.outputDir}".`);
        }
        const res = await client.binary(
          'GET',
          `/projects/${args.projectId}/documents/${args.documentId}/download/${args.language}`,
          { timeoutMs: TRANSFER_TIMEOUT_MS },
        );
        // basename: the name comes from the server, never let it leave outputDir.
        const filename = basename(res.filename ?? `${args.documentId}.${args.language}`);
        if (args.outputDir) {
          const target = join(resolve(args.outputDir), filename);
          const taken = await stat(target).then(
            () => true,
            () => false,
          );
          if (taken && !args.overwrite) {
            throw new ToolInputError(
              `${target} already exists and overwrite is false. Ask the user before calling again with overwrite: true, or choose another outputDir.`,
            );
          }
          await mkdir(resolve(args.outputDir), { recursive: true });
          await writeFile(target, res.data);
          return { filename, written: target, bytes: res.data.length };
        }
        if (!res.contentType.startsWith('text/')) {
          throw new ToolInputError(`${filename} is not a text file; pass outputDir to write it to disk.`);
        }
        const slice = res.data.subarray(0, args.maxInlineBytes);
        return {
          filename,
          bytes: res.data.length,
          content: new TextDecoder().decode(slice),
          truncated: slice.length < res.data.length,
        };
      },
    ),
  );
}
