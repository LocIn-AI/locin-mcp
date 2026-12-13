import { z } from 'zod';
import type { LocinClient } from '../client.js';
import { projectId, readOnly, safe, type ToolContext } from './shared.js';

interface ProjectRow {
  id: number;
  name: string;
  files: unknown;
  createdAt?: string;
  toneProfile?: unknown;
  _count?: { strings?: number };
  isOwner?: boolean;
  accessScope?: string;
  canEdit?: boolean;
}

export async function fetchProjects(client: LocinClient) {
  const rows = await client.get<ProjectRow[]>('/projects');
  return (rows ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    files: p.files,
    strings: p._count?.strings,
    isOwner: p.isOwner,
    accessScope: p.accessScope,
    canEdit: p.canEdit,
    createdAt: p.createdAt,
  }));
}

export function registerProjectTools({ server, client }: ToolContext) {
  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description:
        'List the LocIn projects this API key can open (owned and shared), newest first, with file names, ' +
        'string counts and your access (VIEW or EDIT). Start here to find a projectId. ' +
        'Calls GET /projects. Scope: projects:read.',
      inputSchema: {},
      annotations: { title: 'List projects', ...readOnly },
    },
    safe(async () => ({ projects: await fetchProjects(client) })),
  );

  server.registerTool(
    'get_project',
    {
      title: 'Get project',
      description:
        'Get one project with its files (source language, total strings, strings with at least one translation, ' +
        'total translations) and the translation jobs that ran in the last 24 hours with their progress. ' +
        'Calls GET /projects/:id?includeFiles=true and GET /projects/:id/progress. Scope: projects:read.',
      inputSchema: { projectId },
      annotations: { title: 'Get project', ...readOnly },
    },
    safe(async ({ projectId: id }: { projectId: number }) => {
      const [project, recentJobs] = await Promise.all([
        client.get<ProjectRow>(`/projects/${id}`, { query: { includeFiles: true } }),
        client.get<unknown[]>(`/projects/${id}/progress`),
      ]);
      const { toneProfile, ...rest } = project;
      return { ...rest, hasToneProfile: toneProfile != null, recentJobs };
    }),
  );

  server.registerTool(
    'create_project',
    {
      title: 'Create project',
      description:
        'Create a new LocIn project owned by the key\'s user. Name: 4 to 128 characters. ' +
        'Plan limit: Free accounts hold 3 projects, prepaid credits 10; past that LocIn answers 403. ' +
        'Calls POST /projects. Scope: projects:write.',
      inputSchema: { name: z.string().min(4).max(128).describe('Project name, 4 to 128 characters.') },
      annotations: { title: 'Create project', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    safe(async ({ name }: { name: string }) => client.post('/projects', { body: { name } })),
  );
}
