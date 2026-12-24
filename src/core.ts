import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { diagnose, scanProject, type SourceFile, type Suggestion } from './diagnose.js';
import * as lab from 'webhook-crash-lab';
import {
  demoConfig,
  loadConfig as loadLabConfig,
  runCrashLab,
  SCENARIOS,
  toJson,
  type CrashLabConfig,
  type CrashLabResult,
  type ScenarioId,
} from 'webhook-crash-lab';

export type { CrashLabResult, ScenarioId };
export type { CodeLocation, Suggestion } from './diagnose.js';

/** Fix security first, then duplicates, then ordering: later fixes depend on earlier ones. */
const PRIORITY: ScenarioId[] = [
  'missing-signature',
  'invalid-signature',
  'stale-timestamp',
  'malformed-json',
  'single-valid',
  'duplicate-sequential',
  'duplicate-concurrent',
  'retry-after-failure',
  'out-of-order',
];
export const SCENARIO_IDS = SCENARIOS.map((s) => s.id) as ScenarioId[];

export interface Failure {
  id: ScenarioId;
  title: string;
  why: string;
  fix: string;
  failedChecks: { name: string; detail: string }[];
  responses: number[];
  /** Concrete changes derived from this run, with likely code locations when the project was scanned. */
  suggestions: Suggestion[];
}

export interface Summary {
  name: string;
  ok: boolean;
  summary: { pass: number; fail: number; notTested: number };
  /** Failing scenarios, most important first. */
  failures: Failure[];
  notTested: ScenarioId[];
  scenarios: { id: ScenarioId; status: string }[];
  nextSteps: string[];
  reportPath?: string;
  /** Files scanned for code locations (relative to cwd). Absent when no scan ran. */
  scannedFiles?: string[];
}

export interface SummarizeOptions {
  reportPath?: string | undefined;
  provider?: string | undefined;
  files?: SourceFile[] | undefined;
}

export function summarize(result: CrashLabResult, opts: SummarizeOptions | string = {}): Summary {
  const { reportPath, provider, files } = typeof opts === 'string' ? { reportPath: opts } : opts;
  const rank = (id: ScenarioId) => PRIORITY.indexOf(id);
  const failures = result.scenarios
    .filter((s) => s.status === 'fail')
    .sort((a, b) => rank(a.id) - rank(b.id))
    .map<Failure>((s) => ({
      id: s.id,
      title: s.title,
      why: s.why,
      fix: s.fix,
      failedChecks: s.checks
        .filter((c) => c.status === 'fail')
        .map(({ name, detail }) => ({ name, detail })),
      responses: s.responses,
      suggestions: diagnose(s.id, result, { provider, files }),
    }));
  const notTested = result.scenarios.filter((s) => s.status === 'not-tested').map((s) => s.id);

  const nextSteps: string[] = [];
  if (failures.length) {
    nextSteps.push(
      `Fix in this order: ${failures.map((f) => f.id).join(', ')}. Each failure has "suggestions" based on this run (with likely code locations when the project was scanned) and a general "fix" hint.`,
      'Change the webhook handler (not the test config), then re-run the same tool with the same arguments. Stop when ok is true.',
      'Static checks for the same bugs: eslint-plugin-webhook-safety and eslint-plugin-bullmq.',
    );
  } else if (notTested.length) {
    nextSteps.push(
      'No failures among the tested scenarios, but coverage is incomplete. Enable the untested scenarios below before relying on this result.',
    );
  } else {
    nextSteps.push(
      'All scenarios pass. Keep `npx webhook-crash-lab run` in CI so this stays true.',
    );
  }
  if (notTested.length) {
    nextSteps.push(
      `${notTested.length} scenario(s) not tested (${notTested.join(', ')}): duplicate checks need an \`adapter\` + \`expect.once\`; out-of-order needs \`sequence\` in the config; retry-after-failure needs \`adapter.failNextEffect\`.`,
    );
  }
  return {
    name: result.name,
    ok: result.ok,
    summary: result.summary,
    failures,
    notTested,
    scenarios: result.scenarios.map((s) => ({ id: s.id, status: s.status })),
    nextSteps,
    ...(reportPath ? { reportPath } : {}),
    ...(files ? { scannedFiles: files.map((f) => f.file) } : {}),
  };
}

function writeReport(result: CrashLabResult, reportPath: string): void {
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, toJson(result));
}

export interface RunOptions {
  configPath: string;
  /** Directory relative paths resolve against. Defaults to process.cwd(). */
  cwd?: string;
  scenarios?: ScenarioId[];
  /** If set, the JSON report is written here too. */
  reportPath?: string;
  /** Files or directories (relative to cwd) to search for code locations. Defaults to the whole cwd. */
  handlerPaths?: string[];
  /** Set false to skip the code scan. */
  scan?: boolean;
}

/**
 * Load a crash-lab config (.mjs/.js/.cjs, or .ts/.mts/.cts via jiti or Node type stripping).
 * Delegates to webhook-crash-lab so the CLI and the MCP server accept exactly the same files,
 * and re-reads the file each call so an agent re-running after edits gets the new config.
 */
export async function loadConfig(configPath: string, cwd = process.cwd()): Promise<CrashLabConfig> {
  return loadLabConfig(configPath, cwd);
}

export async function runFromConfig(opts: RunOptions): Promise<Summary> {
  for (const id of opts.scenarios ?? []) {
    if (!SCENARIO_IDS.includes(id)) {
      throw new Error(`Unknown scenario "${id}". Known: ${SCENARIO_IDS.join(', ')}`);
    }
  }
  const config = await loadConfig(opts.configPath, opts.cwd);
  const result = await runCrashLab(
    opts.scenarios?.length ? { ...config, scenarios: opts.scenarios } : config,
  );
  const cwd = opts.cwd ?? process.cwd();
  const reportPath = opts.reportPath && resolve(cwd, opts.reportPath);
  if (reportPath) writeReport(result, reportPath);
  const files = opts.scan === false || result.ok ? undefined : scanProject(cwd, opts.handlerPaths);
  return summarize(result, {
    reportPath,
    provider: (config as { provider?: string }).provider,
    files,
  });
}

export async function runDemo(mode: 'broken' | 'fixed'): Promise<Summary> {
  return summarize(await runCrashLab(demoConfig(mode)), { provider: 'stripe' });
}

function isReport(x: unknown): x is CrashLabResult {
  const r = x as CrashLabResult;
  return (
    !!r &&
    typeof r === 'object' &&
    typeof r.ok === 'boolean' &&
    Array.isArray(r.scenarios) &&
    !!r.summary
  );
}

export function explainReport(input: {
  reportPath?: string;
  report?: unknown;
  cwd?: string;
  /** Signing scheme the handler uses; only changes the examples. Defaults to stripe. */
  provider?: string;
  /** Files or directories to search for code locations. No scan when omitted. */
  handlerPaths?: string[];
}): Summary {
  let report: unknown = input.report;
  if (input.reportPath) {
    const path = resolve(input.cwd ?? process.cwd(), input.reportPath);
    if (!existsSync(path)) throw new Error(`Report not found: ${path}`);
    report = readFileSync(path, 'utf8');
  }
  if (report === undefined)
    throw new Error('Pass reportPath or report (the JSON from `webhook-crash-lab run --json`).');
  if (typeof report === 'string') {
    try {
      report = JSON.parse(report);
    } catch {
      throw new Error('Report is not valid JSON.');
    }
  }
  if (!isReport(report))
    throw new Error(
      'This is not a webhook-crash-lab JSON report (expected ok, summary, scenarios).',
    );
  const files = input.handlerPaths?.length
    ? scanProject(input.cwd ?? process.cwd(), input.handlerPaths)
    : undefined;
  return summarize(report, { reportPath: input.reportPath, provider: input.provider, files });
}

const PREREQUISITES: Record<ScenarioId, string> = {
  'single-valid':
    'none (only target, secret, and event; add adapter and expect.once to assert business state)',
  'duplicate-sequential': 'adapter and expect.once',
  'duplicate-concurrent': 'adapter and expect.once',
  'retry-after-failure': 'adapter with failNextEffect() and expect.once',
  'out-of-order': 'sequence (events and expected) and adapter',
  'invalid-signature': 'none (only target, secret, and event)',
  'missing-signature': 'none (only target, secret, and event)',
  'stale-timestamp':
    'none for timestamped providers (stripe, standard); not applicable to github or razorpay',
  'malformed-json': 'none (only target, secret, and event)',
};

const FALLBACK_STARTER_CONFIG = `// webhook-crash-lab config. Docs: https://github.com/Krrishkumar125/webhook-crash-lab
import { defineConfig } from 'webhook-crash-lab';

export default defineConfig({
  // Your running dev server (or import your app and pass (req) => app.fetch(req)).
  target: 'http://localhost:3000/api/webhooks/stripe',
  // The signing secret your handler verifies with in this environment.
  secret: process.env.STRIPE_WEBHOOK_SECRET ?? 'whsec_test_secret',
  event: {
    id: 'evt_crashlab_1',
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_test_1', metadata: { userId: 'user_1' } } },
  },
  // Point these at a TEST database only. reset() runs before every scenario.
  adapter: {
    async reset() {
      // e.g. await prisma.creditLedger.deleteMany();
    },
    async observe() {
      // e.g. return { credits: (await prisma.user.findUnique({ where: { id: 'user_1' } }))?.credits ?? 0 };
      return {};
    },
  },
  // State after exactly ONE delivery. Keys you leave out are reported as "not tested".
  expect: { once: {} },
});
`;

export interface InitConfigOptions {
  /** Config file path relative to cwd. Defaults to crash-lab.config.mjs. */
  path?: string;
  /** Directory relative paths resolve against. Defaults to process.cwd(). */
  cwd?: string;
}

export interface InitConfigResult {
  path: string;
  nextStep: string;
}

/** Write the starter crash-lab config file without overwriting an existing file. */
export function initConfig(opts: InitConfigOptions = {}): InitConfigResult {
  const file = opts.path ?? 'crash-lab.config.mjs';
  const cwd = opts.cwd ?? process.cwd();
  const labWriter = (lab as { writeStarterConfig?: (f?: string, dir?: string) => string })
    .writeStarterConfig;
  let written: string;
  if (typeof labWriter === 'function') {
    written = labWriter(file, cwd);
  } else {
    written = resolve(cwd, file);
    if (existsSync(written)) throw new Error(`Refusing to overwrite ${written}`);
    mkdirSync(dirname(written), { recursive: true });
    writeFileSync(written, FALLBACK_STARTER_CONFIG);
  }
  return {
    path: written,
    nextStep: `Edit target, event, and adapter in ${written}, then call run_crash_lab with configPath "${file}".`,
  };
}

export function listScenarios() {
  return SCENARIOS.map(({ id, title, what, why, fix }) => ({
    id,
    title,
    what,
    why,
    fix,
    prerequisites: PREREQUISITES[id] ?? 'none',
  }));
}

/** Short human/agent-readable rendering of a summary. */
export function renderSummary(s: Summary): string {
  const lines = [
    `${s.ok ? 'PASS' : 'FAIL'} ${s.name}: ${s.summary.pass} pass, ${s.summary.fail} fail, ${s.summary.notTested} not tested`,
  ];
  for (const f of s.failures) {
    lines.push('', `✗ ${f.id}: ${f.title}`);
    for (const c of f.failedChecks) lines.push(`  ${c.name}: ${c.detail}`);
    lines.push(`  why: ${f.why}`);
    for (const sug of f.suggestions) {
      lines.push(`  suggestion (${sug.kind}): ${sug.finding} ${sug.change}`);
      for (const l of sug.locations) lines.push(`    at ${l.file}:${l.line}  ${l.text}`);
      if (sug.example) lines.push(...sug.example.split('\n').map((e) => `    | ${e}`));
    }
    lines.push(`  fix: ${f.fix}`);
  }
  if (s.scannedFiles) {
    lines.push(
      '',
      s.scannedFiles.length
        ? `Scanned for code locations: ${s.scannedFiles.join(', ')}`
        : 'No webhook handler files found to point at. Pass handlerPaths to choose where to look.',
    );
  }
  lines.push('', 'Next steps:', ...s.nextSteps.map((n) => `- ${n}`));
  if (s.reportPath) lines.push(`Report written to ${s.reportPath}`);
  return lines.join('\n');
}
