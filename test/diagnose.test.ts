import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CrashLabResult } from 'webhook-crash-lab';
import { diagnose, runDemo, runFromConfig, scanProject, renderSummary } from '../src/index.js';

const fixtures = resolve(import.meta.dirname, 'fixtures');
const project = join(fixtures, 'project');

type Scenario = CrashLabResult['scenarios'][number];
function result(...scenarios: Partial<Scenario>[]): CrashLabResult {
  return {
    name: 't',
    startedAt: '',
    ok: false,
    summary: { pass: 0, fail: scenarios.length, notTested: 0 },
    scenarios: scenarios.map((s) => ({
      title: '',
      what: '',
      why: '',
      fix: '',
      status: 'fail',
      checks: [],
      responses: [],
      durationMs: 0,
      ...s,
    })) as Scenario[],
  } as CrashLabResult;
}
const stateFail = {
  name: 'business state',
  status: 'fail',
  detail: 'x',
} as Scenario['checks'][number];

describe('scanProject', () => {
  it('finds webhook handler files and skips dependencies and unrelated code', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wcl-scan-'));
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'node_modules', 'lib'), { recursive: true });
    writeFileSync(join(dir, 'src', 'hooks.ts'), "const sig = req.headers['stripe-signature'];\n");
    writeFileSync(join(dir, 'src', 'math.ts'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'node_modules', 'lib', 'webhook.js'), 'module.exports = 1;\n');
    writeFileSync(join(dir, 'crash-lab.config.mjs'), "export default { target: '/webhook' };\n");
    expect(scanProject(dir).map((f) => f.file)).toEqual([join('src', 'hooks.ts')]);
  });
});

describe('diagnose', () => {
  const files = scanProject(project);

  it('points a rejected valid event at the JSON body parser', () => {
    const [s] = diagnose('single-valid', result({ id: 'single-valid', responses: [400] }), {
      files,
    });
    expect(s?.kind).toBe('raw-body');
    expect(s?.finding).toMatch(/rejected with 400/);
    expect(s?.example).toMatch(/express\.raw/);
    expect(s?.locations[0]).toMatchObject({
      file: join('src', 'webhook.mjs'),
      line: 7,
      text: 'app.use(express.json());',
    });
  });

  it('uses the provider for examples', () => {
    const [s] = diagnose('single-valid', result({ id: 'single-valid', responses: [401] }), {
      provider: 'github',
    });
    expect(s?.example).toMatch(/x-hub-signature-256/);
    expect(s?.locations).toEqual([]);
  });

  it('tells a check-then-insert race from missing dedupe', () => {
    const race = diagnose(
      'duplicate-concurrent',
      result(
        { id: 'duplicate-sequential', status: 'pass' },
        { id: 'duplicate-concurrent', responses: [200, 200], checks: [stateFail] },
      ),
      { files },
    );
    expect(race[0]?.kind).toBe('check-then-insert');
    expect(race[0]?.locations.map((l) => l.line)).toContain(14);

    const none = diagnose(
      'duplicate-sequential',
      result({ id: 'duplicate-sequential', responses: [200, 200, 200], checks: [stateFail] }),
    );
    expect(none[0]?.kind).toBe('no-dedupe');
    expect(none[0]?.finding).toMatch(/3 times/);
    // Both failing: one suggestion, on the sequential scenario.
    const both = result(
      { id: 'duplicate-sequential', checks: [stateFail] },
      { id: 'duplicate-concurrent', checks: [stateFail] },
    );
    expect(diagnose('duplicate-concurrent', both)).toEqual([]);
  });

  it('separates a 2xx after a failed write from a claim saved before the write', () => {
    const ack = diagnose(
      'retry-after-failure',
      result({ id: 'retry-after-failure', responses: [200, 200], checks: [stateFail] }),
      { files },
    );
    expect(ack[0]?.kind).toBe('ack-after-failure');
    expect(ack[0]?.locations[0]).toMatchObject({
      line: 21,
      text: 'return res.status(200).json({ received: true });',
    });

    const claim = diagnose(
      'retry-after-failure',
      result({ id: 'retry-after-failure', responses: [500, 200], checks: [stateFail] }),
      { files },
    );
    expect(claim[0]?.kind).toBe('claim-before-write');
    expect(claim[0]?.locations.some((l) => l.line === 16)).toBe(true);
  });

  it('flags plain signature comparison when a forged event is accepted', () => {
    const [s] = diagnose(
      'invalid-signature',
      result({ id: 'invalid-signature', responses: [200], checks: [stateFail] }),
      { files },
    );
    expect(s?.kind).toBe('signature-not-enforced');
    expect(s?.change).toMatch(/timingSafeEqual/);
    expect(s?.locations[0]?.line).toBe(12);
  });

  it('says when no verification call was found', () => {
    const [s] = diagnose(
      'missing-signature',
      result({ id: 'missing-signature', responses: [200] }),
      { files: [] },
    );
    expect(s?.change).toMatch(/No verification call was found/);
  });

  it('suggests a 400 when verification or parsing crashes', () => {
    expect(
      diagnose('missing-signature', result({ id: 'missing-signature', responses: [500] }))[0]?.kind,
    ).toBe('verify-throws');
    const json = diagnose('malformed-json', result({ id: 'malformed-json', responses: [500] }), {
      files,
    });
    expect(json[0]?.kind).toBe('json-parse-throws');
    expect(json[0]?.locations[0]?.line).toBe(13);
  });

  it('returns nothing for passing or untested scenarios', () => {
    expect(diagnose('out-of-order', result({ id: 'out-of-order', status: 'pass' }))).toEqual([]);
    expect(diagnose('out-of-order', result({ id: 'out-of-order', status: 'not-tested' }))).toEqual(
      [],
    );
  });
});

describe('suggestions in tool results', () => {
  it('every failure of the broken demo gets at least one concrete suggestion', async () => {
    const s = await runDemo('broken');
    for (const f of s.failures) expect(f.suggestions.length, f.id).toBeGreaterThan(0);
    const kinds = Object.fromEntries(s.failures.map((f) => [f.id, f.suggestions[0]?.kind]));
    expect(kinds).toMatchObject({
      'duplicate-concurrent': 'check-then-insert',
      'retry-after-failure': 'claim-before-write',
      'missing-signature': 'verify-throws',
      'stale-timestamp': 'timestamp-not-checked',
      'malformed-json': 'json-parse-throws',
      'out-of-order': 'stale-event-applied',
    });
    expect(s.scannedFiles).toBeUndefined();
  });

  it('run_crash_lab scans the project and renders locations', async () => {
    const s = await runFromConfig({
      configPath: join(fixtures, 'broken.config.mjs'),
      cwd: project,
    });
    expect(s.scannedFiles).toEqual([join('src', 'webhook.mjs')]);
    const race = s.failures.find((f) => f.id === 'duplicate-concurrent');
    expect(race?.suggestions[0]?.locations[0]?.file).toBe(join('src', 'webhook.mjs'));
    const text = renderSummary(s);
    expect(text).toMatch(/suggestion \(check-then-insert\)/);
    expect(text).toMatch(/at src.webhook\.mjs:14/);
  });

  it('skips the scan when asked', async () => {
    const s = await runFromConfig({
      configPath: join(fixtures, 'broken.config.mjs'),
      cwd: project,
      scan: false,
    });
    expect(s.scannedFiles).toBeUndefined();
  });
});
