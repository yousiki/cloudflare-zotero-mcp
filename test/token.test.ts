import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorizationCode, parseOptions, saveToken } from '../scripts/get-token.js';

describe('token helper', () => {
  const origin = 'https://library.example.org';
  test('defaults to read with or without a destination', () => {
    expect(parseOptions([origin]).scopes).toEqual(['zotero:read']);
    expect(parseOptions(['--out', 'file', origin]).scopes).toEqual(['zotero:read']);
    expect(parseOptions([origin, '--write', '--out', 'file']).scopes).toEqual([
      'zotero:read',
      'zotero:write',
    ]);
    for (const args of [
      [origin, '--out'],
      [origin, '--unknown'],
      ['http://library.example.org'],
      [`${origin}/mcp`],
      [origin, origin],
    ]) {
      expect(() => parseOptions(args)).toThrow();
    }
  });
  test('accepts the matching local authorization response', () => {
    const location = `http://localhost:9998/callback?state=s&code=sample&iss=${origin}`;
    expect(authorizationCode(location, origin, 's')).toBe('sample');
    for (const other of [
      location.replace('9998', '9997'),
      location.replace('state=s', 'state=q'),
      location.replace('library', 'other'),
    ]) {
      expect(() => authorizationCode(other, origin, 's')).toThrow();
    }
  });
  test('creates a private file exactly once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zotero-cli-'));
    try {
      const file = join(dir, 'output');
      saveToken(file, 'first');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(() => saveToken(file, 'second')).toThrow();
      symlinkSync(file, join(dir, 'link'));
      expect(() => saveToken(join(dir, 'link'), 'third')).toThrow();
      expect(readFileSync(file, 'utf8')).toBe('first');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
