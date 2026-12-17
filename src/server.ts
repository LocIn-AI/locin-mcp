import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { LocinClient } from './client.js';
import { describeError } from './errors.js';
import { registerAgentTools } from './tools/agent.js';
import { registerDocumentTools } from './tools/documents.js';
import { registerFileTools } from './tools/files.js';
import { fetchProjects, registerProjectTools } from './tools/projects.js';
import type { ToolContext } from './tools/shared.js';
import { registerStringTools } from './tools/strings.js';
import { registerToneTools } from './tools/tone.js';
import { registerTranslateTools } from './tools/translate.js';
import { VERSION } from './version.js';

const INSTRUCTIONS = `LocIn stores an app's source strings and their translations.
A project holds files (e.g. "common"); a file holds strings (key + source text); a string holds one translation per language.
Typical flow: list_projects -> get_project -> list_strings or get_string -> upsert_strings or upload_file -> translate_strings -> export_project.
Machine translation (translate_strings, translate_one_string, retry_job) counts against the user's plan; set_translations does not.
To make existing translations read better: improve_translations (Free: 20 a day). To make translations sound like the user: learn_writing_style with text they wrote, show them the patch, then apply it.
Whole documents (DOCX, Markdown, TXT, TeX, text PDF) are separate from strings: translate_document -> document_status until every language is completed -> download_document.
To translate with your own model at no credit cost: prepare_translation -> translate the items yourself -> submit_translations -> fix rejected -> repeat while remaining > 0 (prompt: translate-with-my-agent).
Supported languages: en, tr, es, fr, de, it, pt, ja, ko, zh (Simplified), zh-Hant (Traditional), ar, ru, nl, pl, sv, da, nb (Norwegian), fi, cs, uk, el, ro, hu, he, hi, id, th, vi, ms.`;

export interface ServerOptions {
  sleep?: (ms: number) => Promise<void>;
  localFiles?: boolean;
}

export function createServer(client: LocinClient, options: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: 'locin', version: VERSION }, { instructions: INSTRUCTIONS });
  const ctx: ToolContext = {
    server,
    client,
    localFiles: options.localFiles ?? true,
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  };

  registerProjectTools(ctx);
  registerStringTools(ctx);
  registerTranslateTools(ctx);
  registerFileTools(ctx);
  registerToneTools(ctx);
  registerAgentTools(ctx);
  registerDocumentTools(ctx);

  server.registerResource(
    'projects',
    'locin://projects',
    {
      title: 'LocIn projects',
      description: 'The projects this API key can open, with file names and string counts.',
      mimeType: 'application/json',
    },
    async (uri) => {
      let text: string;
      try {
        text = JSON.stringify(await fetchProjects(client), null, 2);
      } catch (err) {
        text = JSON.stringify({ error: describeError(err) });
      }
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text }] };
    },
  );

  return server;
}
