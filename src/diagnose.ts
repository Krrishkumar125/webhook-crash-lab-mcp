import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { CrashLabResult, ScenarioId } from 'webhook-crash-lab';

type ScenarioResult = CrashLabResult['scenarios'][number];

export interface CodeLocation {
  /** Path relative to the project directory. */
  file: string;
  line: number;
  text: string;
}

export interface Suggestion {
  /** Stable identifier for the kind of problem, e.g. `raw-body` or `check-then-insert`. */
  kind: string;
  /** What the deliveries showed, in terms of this run's responses and state. */
  finding: string;
  /** What to change in the handler. */
  change: string;
  /** A short example for the provider and stack in use. */
  example?: string;
  /** Lines in the project that probably need the change. Found by pattern matching, so check them. */
  locations: CodeLocation[];
}

export interface SourceFile {
  file: string;
  lines: string[];
}

export type Provider = 'stripe' | 'github' | 'razorpay' | 'standard';

export interface DiagnoseContext {
  provider?: Provider | string | undefined;
  /** Candidate handler files from `scanProject`. Empty means no code locations. */
  files?: SourceFile[];
}

const SOURCE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.vercel',
]);
const WEBHOOK_HINT =
  /webhook|stripe-signature|x-hub-signature|x-razorpay-signature|webhook-signature|constructEvent/i;
const MAX_FILES = 40;
const MAX_BYTES = 300_000;
const MAX_ENTRIES = 5_000;
const MAX_LOCATIONS = 5;

/**
 * Find files that look like webhook handlers: a path or content mentioning webhooks or a provider's
 * signature header. Walks `paths` (files or directories, relative to `cwd`), or all of `cwd`.
 */
export function scanProject(cwd: string, paths: string[] = ['.']): SourceFile[] {
  const out: SourceFile[] = [];
  let seen = 0;
  const visit = (abs: string, depth: number): void => {
    if (out.length >= MAX_FILES || seen++ > MAX_ENTRIES || depth > 10) return;
    let st;
    try {
      st = statSync(abs);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      for (const name of readdirSync(abs).sort()) {
        if (!SKIP_DIRS.has(name) && !name.startsWith('.')) visit(join(abs, name), depth + 1);
      }
      return;
    }
    if (!SOURCE_EXT.test(abs) || st.size > MAX_BYTES || /\.d\.[cm]?ts$/.test(abs)) return;
    if (/crash-lab\.config\./.test(abs)) return;
    const text = readFileSync(abs, 'utf8');
    // Match the path below cwd only: a parent folder named after webhooks says nothing about this file.
    const rel = relative(cwd, abs) || abs;
    if (!WEBHOOK_HINT.test(rel) && !WEBHOOK_HINT.test(text)) return;
    out.push({ file: rel, lines: text.split(/\r?\n/) });
  };
  for (const p of paths) visit(resolve(cwd, p), 0);
  return out;
}

const PATTERNS = {
  jsonBody:
    /\b(?:express|bodyParser)\.json\s*\(|\b(?:req|request)\.json\s*\(\s*\)|\bapp\.use\s*\(\s*json\s*\(/,
  verify:
    /constructEvent(?:Async)?\s*\(|verifySignature|validateWebhookSignature|verifyWebhook|\.verify\s*\(|createHmac\s*\(|timingSafeEqual/,
  plainCompare:
    /(?:signature|expected|digest|hmac|\bsig\b)[^=\n]*(?:===|!==)|(?:===|!==)\s*[\w.]*(?:signature|expected|digest|hmac|\bsig\b)/i,
  jsonParse: /JSON\.parse\s*\(|\b(?:req|request)\.json\s*\(\s*\)/,
  checkThenInsert:
    /\.(?:findUnique|findFirst|findOne|findOneBy|exists|count)\s*\(|\b(?:sismember|hexists|hget)\s*\(|\bSELECT\b[^\n]*\b(?:event|webhook)/i,
  claim:
    /processed_?events?|webhook_?events?|processedEvent|webhookEvent|\bset\s*\([^)]*['"]NX['"]|event\.id/i,
  ackOk:
    /status\s*\(\s*20\d\s*\)|sendStatus\s*\(\s*20\d\s*\)|status:\s*20\d|received:\s*true|new Response\s*\(\s*(?:null|'ok'|"ok")/,
  eventType: /event\.type\s*(?:===|==)|case\s+['"][a-z_]+\.[a-z_.]+['"]/,
} as const;

function find(files: SourceFile[], re: RegExp): CodeLocation[] {
  const hits: CodeLocation[] = [];
  for (const { file, lines } of files) {
    lines.forEach((text, i) => {
      if (hits.length < MAX_LOCATIONS && re.test(text))
        hits.push({ file, line: i + 1, text: text.trim().slice(0, 160) });
    });
  }
  return hits;
}

/** `catch` blocks that answer 2xx within a few lines: the provider then never retries. */
function findAckInCatch(files: SourceFile[]): CodeLocation[] {
  const hits: CodeLocation[] = [];
  for (const { file, lines } of files) {
    lines.forEach((text, i) => {
      if (hits.length >= MAX_LOCATIONS || !/\bcatch\b/.test(text)) return;
      for (let j = i; j < Math.min(lines.length, i + 6); j++) {
        if (PATTERNS.ackOk.test(lines[j] ?? '')) {
          hits.push({ file, line: j + 1, text: (lines[j] ?? '').trim().slice(0, 160) });
          return;
        }
      }
    });
  }
  return hits;
}

const RAW_BODY_EXAMPLE: Record<Provider, string> = {
  stripe: [
    '// Express: raw body on the webhook route only, registered before any express.json()',
    "app.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {",
    "  const event = stripe.webhooks.constructEvent(req.body, req.get('stripe-signature'), secret);",
    '});',
    '// Next.js App Router: const body = await req.text(); then constructEvent(body, sig, secret)',
  ].join('\n'),
  github: [
    "app.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {",
    "  const expected = 'sha256=' + createHmac('sha256', secret).update(req.body).digest('hex');",
    "  const given = req.get('x-hub-signature-256') ?? '';",
    '  const ok = given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));',
    '});',
  ].join('\n'),
  razorpay: [
    "app.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {",
    "  const ok = validateWebhookSignature(req.body.toString('utf8'), req.get('x-razorpay-signature'), secret);",
    '});',
  ].join('\n'),
  standard: [
    "import { Webhook } from 'standardwebhooks';",
    "app.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {",
    "  const event = new Webhook(secret).verify(req.body.toString('utf8'), req.headers); // throws on a bad signature or timestamp",
    '});',
  ].join('\n'),
};

const REJECT_EXAMPLE = [
  'let event;',
  'try {',
  '  event = verify(rawBody, signatureHeader, secret);',
  '} catch {',
  "  return res.status(400).send('invalid signature'); // never 500: a 5xx makes the provider retry",
  '}',
].join('\n');

const DEDUPE_EXAMPLE = [
  '-- SQL: one row per event, enforced by the database',
  'CREATE TABLE processed_events (id text PRIMARY KEY);',
  '-- in the same transaction as the business write:',
  'INSERT INTO processed_events (id) VALUES ($1) ON CONFLICT DO NOTHING; -- 0 rows: duplicate, return 200 and stop',
  '',
  '// Prisma: create first and treat the unique violation as a duplicate',
  'await prisma.$transaction(async (tx) => {',
  '  await tx.processedEvent.create({ data: { id: event.id } }); // throws P2002 on a duplicate',
  '  await grantCredits(tx, event);',
  '});',
  '',
  '// BullMQ: queue.add(name, data, { jobId: event.id }) ignores a second add with the same id',
].join('\n');

const providerOf = (p: DiagnoseContext['provider']): Provider =>
  p === 'github' || p === 'razorpay' || p === 'standard' ? p : 'stripe';

const codes = (s: ScenarioResult) => s.responses.join(', ') || 'no response';
const has = (s: ScenarioResult, pred: (c: number) => boolean) => s.responses.some(pred);
const is2xx = (c: number) => c >= 200 && c < 300;
const is4xx = (c: number) => c >= 400 && c < 500;
const is5xx = (c: number) => c >= 500;
const stateFailed = (s: ScenarioResult) =>
  s.checks.some((c) => c.name === 'business state' && c.status === 'fail');

/**
 * Turn one failing scenario into concrete changes, using what the run observed (status codes, which
 * related scenarios passed) and, when project files are given, the lines that probably need the change.
 */
export function diagnose(
  id: ScenarioId,
  result: CrashLabResult,
  ctx: DiagnoseContext = {},
): Suggestion[] {
  const s = result.scenarios.find((x) => x.id === id);
  if (!s || s.status !== 'fail') return [];
  const status = (other: ScenarioId) => result.scenarios.find((x) => x.id === other)?.status;
  const files = ctx.files ?? [];
  const provider = providerOf(ctx.provider);
  const out: Suggestion[] = [];

  switch (id) {
    case 'single-valid':
      if (has(s, is4xx)) {
        out.push({
          kind: 'raw-body',
          finding: `A correctly signed event was rejected with ${codes(s)}.`,
          change:
            'Verify the signature over the exact raw request body, before any JSON body parser runs, and use the same secret as the crash-lab config. Re-serialized JSON never matches the signature.',
          example: RAW_BODY_EXAMPLE[provider],
          locations: find(files, PATTERNS.jsonBody),
        });
      } else if (has(s, is5xx)) {
        out.push({
          kind: 'valid-event-crash',
          finding: `A valid event made the handler answer ${codes(s)}.`,
          change:
            'Read the stack trace in the server log for this delivery. Common causes are a missing env var (secret, database URL) in the test setup or a field the handler expects that the config event lacks.',
          locations: find(files, PATTERNS.verify),
        });
      } else if (stateFailed(s)) {
        out.push({
          kind: 'effect-missing',
          finding: 'The handler answered 2xx but the expected business effect is wrong.',
          change:
            'Await the work before responding (no fire and forget), and check that `expect.once` in the config describes the effect this event should have.',
          locations: find(files, PATTERNS.eventType),
        });
      }
      break;

    case 'duplicate-sequential':
    case 'duplicate-concurrent': {
      if (!stateFailed(s)) break;
      const race = id === 'duplicate-concurrent' && status('duplicate-sequential') === 'pass';
      if (race) {
        out.push({
          kind: 'check-then-insert',
          finding:
            'Repeated deliveries one after another are deduplicated, but parallel copies all applied the effect. The handler checks whether the event was seen and then writes, and parallel requests all pass the check.',
          change:
            'Replace the read then write with one atomic step: a unique insert of event.id that decides who does the work (ON CONFLICT DO NOTHING, Prisma create with a unique id, or Redis SET NX).',
          example: DEDUPE_EXAMPLE,
          locations: find(files, PATTERNS.checkThenInsert),
        });
      } else if (id === 'duplicate-sequential' || status('duplicate-sequential') !== 'fail') {
        out.push({
          kind: 'no-dedupe',
          finding: `The same event delivered ${s.responses.length} times applied its effect more than once.`,
          change:
            'Record event.id with a unique constraint in the same transaction as the business write, right after the signature check, and return 2xx without doing the work when it already exists.',
          example: DEDUPE_EXAMPLE,
          locations: find(files, PATTERNS.verify),
        });
      }
      break;
    }

    case 'retry-after-failure':
      if (is2xx(s.responses[0] ?? 0)) {
        out.push({
          kind: 'ack-after-failure',
          finding: `The business write failed but the handler answered ${s.responses[0]}, so the provider will never retry and the event is lost.`,
          change:
            'Let the error reach the framework, or return 500, when the work fails. Do not catch it and answer 2xx.',
          locations: findAckInCatch(files),
        });
      } else if (stateFailed(s)) {
        out.push({
          kind: 'claim-before-write',
          finding:
            'The first delivery failed with a 5xx as it should, but the retry did not apply the effect. The event id was saved before the write, so the retry was skipped as a duplicate.',
          change:
            'Save the event id in the same transaction as the business write, so a failed write also rolls back the claim. If they cannot share a transaction, delete the claim when the work fails.',
          example: DEDUPE_EXAMPLE,
          locations: find(files, PATTERNS.claim),
        });
      }
      break;

    case 'out-of-order':
      if (stateFailed(s)) {
        out.push({
          kind: 'stale-event-applied',
          finding: 'An older event delivered after a newer one overwrote the newer state.',
          change:
            provider === 'stripe'
              ? 'Store the `created` time (or a version) of the last event applied per object and ignore events older than it, or fetch the object from the Stripe API instead of trusting the payload.'
              : 'Store a version or timestamp of the last event applied per object and ignore events older than it.',
          example: [
            'const last = await db.subscription.findUnique({ where: { id }, select: { eventCreated: true } });',
            'if (last && last.eventCreated >= event.created) return res.sendStatus(200); // older event: ignore',
          ].join('\n'),
          locations: find(files, PATTERNS.eventType),
        });
      }
      break;

    case 'invalid-signature':
    case 'missing-signature':
    case 'stale-timestamp': {
      const what =
        id === 'invalid-signature'
          ? 'a forged signature'
          : id === 'missing-signature'
            ? 'no signature header'
            : 'a signature older than 5 minutes';
      if (has(s, is5xx)) {
        out.push({
          kind: 'verify-throws',
          finding: `A delivery with ${what} crashed the handler (${codes(s)}). A 5xx tells the provider to retry and hides real errors.`,
          change: 'Catch the verification error and answer 400.',
          example: REJECT_EXAMPLE,
          locations: find(files, PATTERNS.verify),
        });
      } else if (has(s, is2xx)) {
        const verify = find(files, PATTERNS.verify);
        const compare = find(files, PATTERNS.plainCompare);
        out.push({
          kind: id === 'stale-timestamp' ? 'timestamp-not-checked' : 'signature-not-enforced',
          finding: `A delivery with ${what} was accepted (${codes(s)})${stateFailed(s) ? ' and changed state' : ''}.`,
          change:
            id === 'stale-timestamp'
              ? provider === 'standard'
                ? "Use the standardwebhooks library's verify, which rejects old timestamps, or check webhook-timestamp is within 5 minutes."
                : 'Use stripe.webhooks.constructEvent, which rejects timestamps older than 300 seconds by default, or check the t= value yourself. Do not pass a huge tolerance.'
              : `Verify the signature before any work and return 400 when it fails.${verify.length ? '' : ' No verification call was found in the scanned files.'}${compare.length ? ' Compare signatures with crypto.timingSafeEqual, not ===.' : ''}`,
          example: id === 'stale-timestamp' ? undefined : REJECT_EXAMPLE,
          locations: [...compare, ...verify].slice(0, MAX_LOCATIONS),
        });
      }
      break;
    }

    case 'malformed-json':
      if (has(s, is5xx)) {
        out.push({
          kind: 'json-parse-throws',
          finding: `A body that is not JSON crashed the handler (${codes(s)}).`,
          change:
            'Verify the signature first, then parse inside try/catch and answer 400 on a parse error.',
          locations: find(files, PATTERNS.jsonParse),
        });
      } else if (has(s, is2xx)) {
        out.push({
          kind: 'malformed-accepted',
          finding: `A body that is not JSON was accepted (${codes(s)}).`,
          change: 'Answer 400 when the body cannot be parsed, after the signature check.',
          locations: find(files, PATTERNS.jsonParse),
        });
      }
      break;
  }
  return out;
}
