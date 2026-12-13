import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { unzipSync } from 'fflate';
import { z } from 'zod';
import { ToolInputError } from '../errors.js';
import { language, projectId, safe, type ToolContext } from './shared.js';

const EXPORT_FORMATS = ['json', 'csv', 'ios', 'android', 'properties', 'i18next'] as const;
const UPLOAD_FORMATS = ['json', 'csv', 'ios', 'android', 'properties'] as const;
type UploadFormat = (typeof UPLOAD_FORMATS)[number];

/** The upload route's multipart limit; the JSON body route is held to the same size here. */
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_INLINE_BYTES = 100_000;
const EXPORT_TIMEOUT_MS = 120_000;

const FORMAT_BY_EXTENSION: Record<string, UploadFormat> = {
  '.json': 'json',
  '.csv': 'csv',
  '.strings': 'ios',
  '.xml': 'android',
  '.properties': 'properties',
};

interface ExportedFile {
  path: string;
  data: Uint8Array;
}

/** Unpacks the export: CSV comes as one file, every other format as a ZIP with one folder per language. */
export function unpackExport(data: Uint8Array, contentType: string, filename: string | null): ExportedFile[] {
  const isZip = contentType.includes('zip') || (data[0] === 0x50 && data[1] === 0x4b);
  if (!isZip) return [{ path: filename ?? 'export', data }];
  return Object.entries(unzipSync(data))
    .filter(([path]) => !path.endsWith('/'))
    .map(([path, bytes]) => ({ path, data: bytes }));
}

/** Resolves a ZIP entry inside outDir, refusing entries that would escape it. */
export function safeTarget(outDir: string, entry: string): string {
  const target = resolve(outDir, entry);
  const rel = relative(outDir, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new ToolInputError(`Refusing to write export entry outside outputDir: ${entry}`);
  }
  return target;
}

async function exists(path: string) {
  return stat(path).then(
    () => true,
    () => false,
  );
}

export function registerFileTools({ server, client }: ToolContext) {
  server.registerTool(
    'export_project',
    {
      title: 'Export translations',
      description:
        'Export a project\'s strings and translations as locale files: json, csv, ios (.strings), android ' +
        '(strings.xml), properties or i18next. CSV is one file; other formats come as one folder per language ' +
        '(e.g. "es/common.json"). Without outputDir the file contents are returned inline (cut off past ' +
        'maxInlineBytes). With outputDir (an absolute path) the files are written there and only their paths are ' +
        'returned; existing files are not replaced unless overwrite is true. ' +
        'Calls POST /projects/:id/export. Scope: export.',
      inputSchema: {
        projectId,
        format: z.enum(EXPORT_FORMATS).default('json'),
        languages: z.array(language).min(1).optional().describe('Languages to include. Default: all translated languages.'),
        fileNames: z.array(z.string().min(1)).min(1).optional().describe('Only these files. Default: all files.'),
        stringIds: z.array(z.number().int().positive()).min(1).optional().describe('Only these strings.'),
        fileRenamings: z
          .record(z.string(), z.string())
          .optional()
          .describe('Map of file name to output base name, e.g. {"common": "translation"}.'),
        outputDir: z.string().optional().describe('Absolute directory to write the files into, e.g. the app\'s locales folder.'),
        overwrite: z.boolean().default(false).describe('Replace files that already exist in outputDir.'),
        maxInlineBytes: z
          .number()
          .int()
          .min(1000)
          .max(1_000_000)
          .default(DEFAULT_MAX_INLINE_BYTES)
          .describe('When returning contents inline, stop after this many bytes in total.'),
      },
      annotations: { title: 'Export translations', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    safe(
      async (args: {
        projectId: number;
        format: string;
        languages?: string[];
        fileNames?: string[];
        stringIds?: number[];
        fileRenamings?: Record<string, string>;
        outputDir?: string;
        overwrite: boolean;
        maxInlineBytes: number;
      }) => {
        if (args.outputDir !== undefined && !isAbsolute(args.outputDir)) {
          throw new ToolInputError(`outputDir must be an absolute path, got "${args.outputDir}".`);
        }
        const res = await client.binary('POST', `/projects/${args.projectId}/export`, {
          body: {
            format: args.format,
            languages: args.languages,
            fileNames: args.fileNames,
            stringIds: args.stringIds,
            fileRenamings:
              args.fileRenamings && Object.keys(args.fileRenamings).length ? args.fileRenamings : undefined,
          },
          timeoutMs: EXPORT_TIMEOUT_MS,
        });
        const files = unpackExport(res.data, res.contentType, res.filename);

        if (args.outputDir) {
          const outDir = resolve(args.outputDir);
          const targets = files.map((f) => ({ ...f, target: safeTarget(outDir, f.path) }));
          if (!args.overwrite) {
            const taken = [];
            for (const t of targets) if (await exists(t.target)) taken.push(t.target);
            if (taken.length) {
              throw new ToolInputError(
                `These files already exist and overwrite is false: ${taken.join(', ')}. ` +
                  'Ask the user before calling again with overwrite: true, or choose another outputDir.',
              );
            }
          }
          for (const t of targets) {
            await mkdir(dirname(t.target), { recursive: true });
            await writeFile(t.target, t.data);
          }
          return { format: args.format, outputDir: outDir, written: targets.map((t) => t.target) };
        }

        const decoder = new TextDecoder();
        let budget = args.maxInlineBytes;
        const out = files.map((f) => {
          if (budget <= 0) return { path: f.path, bytes: f.data.length, content: null, truncated: true };
          const slice = f.data.length > budget ? f.data.subarray(0, budget) : f.data;
          budget -= slice.length;
          return {
            path: f.path,
            bytes: f.data.length,
            content: decoder.decode(slice),
            truncated: slice.length < f.data.length,
          };
        });
        const truncated = out.some((f) => f.truncated);
        return {
          format: args.format,
          files: out,
          note: truncated
            ? 'Some content was cut off. Pass outputDir to write the full files to disk, or raise maxInlineBytes.'
            : undefined,
        };
      },
    ),
  );

  server.registerTool(
    'upload_file',
    {
      title: 'Upload locale file',
      description:
        'Upload a source locale file (json, csv, ios .strings, android strings.xml, properties) to add and update ' +
        'source strings. Give a local path or the content itself. Keys in the file are created or updated; keys ' +
        'missing from the file are kept. Nested JSON keeps its structure. The format is guessed from the file ' +
        'extension when not given, and fileName defaults to the file name without extension. sourceLanguage is ' +
        'required for a new file and must match the existing file otherwise. At most 10 MB. Plan limit: Free ' +
        'accounts hold 200 strings in total; past that the upload is cut short and the result says truncated: true. ' +
        'The file content is sent to LocIn. Calls POST /projects/:id/strings/upload. Scope: upload.',
      inputSchema: {
        projectId,
        path: z.string().optional().describe('Absolute path of the local file to upload.'),
        content: z.string().optional().describe('The file content, when there is no file on disk.'),
        format: z.enum(UPLOAD_FORMATS).optional(),
        fileName: z.string().optional().describe('Logical file name in LocIn, e.g. "common".'),
        sourceLanguage: language.optional().describe('Language of the file. Required when the file is new in LocIn.'),
      },
      annotations: { title: 'Upload locale file', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    safe(
      async (args: {
        projectId: number;
        path?: string;
        content?: string;
        format?: UploadFormat;
        fileName?: string;
        sourceLanguage?: string;
      }) => {
        if ((args.path === undefined) === (args.content === undefined)) {
          throw new ToolInputError('Give exactly one of path or content.');
        }
        let data: string;
        let fileName = args.fileName;
        let format = args.format;
        if (args.path !== undefined) {
          if (!isAbsolute(args.path)) throw new ToolInputError(`path must be absolute, got "${args.path}".`);
          const info = await stat(args.path).catch(() => null);
          if (!info?.isFile()) throw new ToolInputError(`No file at ${args.path}.`);
          if (info.size > MAX_UPLOAD_BYTES) throw new ToolInputError(`${args.path} is larger than 10 MB.`);
          data = await readFile(args.path, 'utf8');
          const ext = extname(args.path).toLowerCase();
          format ??= FORMAT_BY_EXTENSION[ext];
          fileName ??= basename(args.path, extname(args.path));
        } else {
          data = args.content!;
          if (Buffer.byteLength(data) > MAX_UPLOAD_BYTES) throw new ToolInputError('content is larger than 10 MB.');
        }
        if (!format) {
          throw new ToolInputError(`Could not tell the format from the file extension; pass format (${UPLOAD_FORMATS.join(', ')}).`);
        }
        const result = await client.post<Record<string, unknown>>(`/projects/${args.projectId}/strings/upload`, {
          body: { format, fileName, sourceLanguage: args.sourceLanguage, data },
          timeoutMs: EXPORT_TIMEOUT_MS,
        });
        return {
          fileName: fileName ?? 'default',
          ...result,
          note: result?.truncated
            ? 'The plan\'s string limit was reached, so only part of the file was stored. The user can upgrade at https://app.locin.dev.'
            : undefined,
        };
      },
    ),
  );
}
