import { describe, expect, it } from 'vitest';
import { safeTarget, unpackExport } from '../src/tools/files.js';

describe('export helpers', () => {
  it('treats a non-zip export (CSV) as one file', () => {
    const files = unpackExport(new TextEncoder().encode('File,Key,en\n'), 'text/csv', 'export_app.csv');
    expect(files).toHaveLength(1);
    expect(files[0]!.path).toBe('export_app.csv');
  });

  it('refuses zip entries that escape the output directory', () => {
    expect(safeTarget('/tmp/out', 'es/common.json')).toBe('/tmp/out/es/common.json');
    expect(() => safeTarget('/tmp/out', '../etc/passwd')).toThrow(/outside outputDir/);
    expect(() => safeTarget('/tmp/out', '/etc/passwd')).toThrow(/outside outputDir/);
  });
});
