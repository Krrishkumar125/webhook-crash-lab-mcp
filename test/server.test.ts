import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from '../src/index.js';

const fixtures = resolve(import.meta.dirname, 'fixtures');
const client = new Client({ name: 'test', version: '0.0.0' });

beforeAll(async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([createServer().connect(a), client.connect(b)]);
});
afterAll(() => client.close());

type ToolResult = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: { type: string; text: string }[];
};
const call = (name: string, args: Record<string, unknown>) =>
  client.callTool({ name, arguments: args }) as Promise<ToolResult>;

describe('MCP server', () => {
  it('lists the tools with descriptions', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'explain_report',
      'init_config',
      'list_scenarios',
      'run_crash_lab',
      'run_demo',
    ]);
    for (const t of tools) expect(t.description?.length).toBeGreaterThan(40);
  });

  it('run_demo returns structured content and readable text', async () => {
    const r = await call('run_demo', { mode: 'broken' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent?.ok).toBe(false);
    expect(r.content[0]?.text).toMatch(/FAIL/);
  });

  it('run_crash_lab runs a config file', async () => {
    const r = await call('run_crash_lab', { configPath: 'fixed.config.mjs', cwd: fixtures });
    expect(r.structuredContent?.ok).toBe(true);
    expect(r.content[0]?.text).toMatch(/All scenarios pass/);
  });

  it('returns isError for a bad config instead of crashing', async () => {
    const r = await call('run_crash_lab', { configPath: 'missing.mjs', cwd: fixtures });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/Config not found/);
  });

  it('explain_report and list_scenarios', async () => {
    const demo = await call('run_demo', { mode: 'fixed' });
    expect(demo.structuredContent?.ok).toBe(true);
    const bad = await call('explain_report', { report: '{}' });
    expect(bad.isError).toBe(true);
    const list = await call('list_scenarios', {});
    const scenarios = list.structuredContent?.scenarios as {
      id: string;
      prerequisites: string;
    }[];
    expect(scenarios.length).toBeGreaterThanOrEqual(8);
    expect(scenarios.find((s) => s.id === 'duplicate-sequential')?.prerequisites).toMatch(
      /adapter.*expect\.once/,
    );
    expect(scenarios.find((s) => s.id === 'out-of-order')?.prerequisites).toMatch(/sequence/);
    expect(list.content[0]?.text).toMatch(/prerequisites:/);
  });

  it('init_config writes a starter config and refuses to overwrite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wcl-mcp-server-init-'));
    const first = await call('init_config', { cwd: dir });
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent?.path).toBe(join(dir, 'crash-lab.config.mjs'));
    expect(first.content[0]?.text).toMatch(/run_crash_lab/);
    expect(readFileSync(join(dir, 'crash-lab.config.mjs'), 'utf8')).toMatch(
      /export default defineConfig/,
    );
    const second = await call('init_config', { cwd: dir });
    expect(second.isError).toBe(true);
    expect(second.content[0]?.text).toMatch(/Refusing to overwrite/);
  });

  it('run_crash_lab returns suggestions with code locations through the protocol', async () => {
    const r = await call('run_crash_lab', {
      configPath: resolve(fixtures, 'broken.config.mjs'),
      cwd: resolve(fixtures, 'project'),
      handlerPaths: ['src'],
    });
    expect(r.isError).toBeFalsy();
    const failures = r.structuredContent?.failures as {
      id: string;
      suggestions: { kind: string; locations: { file: string; line: number }[] }[];
    }[];
    const race = failures.find((f) => f.id === 'duplicate-concurrent');
    expect(race?.suggestions[0]?.kind).toBe('check-then-insert');
    expect(race?.suggestions[0]?.locations[0]?.line).toBe(14);
    expect(r.content[0]?.text).toMatch(/suggestion \(check-then-insert\)/);
  });
});
