import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  explainReport,
  initConfig,
  listScenarios,
  renderSummary,
  runDemo,
  runFromConfig,
  SCENARIO_IDS,
  type Summary,
} from './core.js';

export const VERSION = '0.4.0';

const summaryShape = {
  name: z.string(),
  ok: z.boolean(),
  summary: z.object({ pass: z.number(), fail: z.number(), notTested: z.number() }),
  failures: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      why: z.string(),
      fix: z.string(),
      failedChecks: z.array(z.object({ name: z.string(), detail: z.string() })),
      responses: z.array(z.number()),
      suggestions: z.array(
        z.object({
          kind: z.string(),
          finding: z.string(),
          change: z.string(),
          example: z.string().optional(),
          locations: z.array(z.object({ file: z.string(), line: z.number(), text: z.string() })),
        }),
      ),
    }),
  ),
  notTested: z.array(z.string()),
  scenarios: z.array(z.object({ id: z.string(), status: z.string() })),
  nextSteps: z.array(z.string()),
  reportPath: z.string().optional(),
  scannedFiles: z.array(z.string()).optional(),
};

async function respond(work: () => Promise<Summary> | Summary) {
  try {
    const s = await work();
    return {
      content: [{ type: 'text' as const, text: renderSummary(s) }],
      structuredContent: s as unknown as Record<string, unknown>,
    };
  } catch (err) {
    return { isError: true, content: [{ type: 'text' as const, text: (err as Error).message }] };
  }
}

export function createServer(): McpServer {
  const server = new McpServer({ name: 'webhook-crash-lab', version: VERSION });

  server.registerTool(
    'run_crash_lab',
    {
      title: 'Run webhook-crash-lab',
      description:
        'Replay hostile webhook deliveries (duplicates, concurrent duplicates, a retry after a failed write, out-of-order events, forged/missing/stale signatures, malformed JSON) against the handler described by a crash-lab config file. Returns failures in fix order, each with concrete suggestions derived from this run (status codes, which related scenarios passed) and the likely lines to change in the project. Fix the handler, then call again with the same arguments until ok is true. Use a TEST database and test secret only. Create a config with `init_config` (or `npx webhook-crash-lab init`) if none exists.',
      inputSchema: {
        configPath: z
          .string()
          .describe(
            'Path to a crash-lab config (.mjs, .js, .cjs, .ts, .mts or .cts), relative to cwd',
          ),
        cwd: z
          .string()
          .optional()
          .describe('Project directory; defaults to the server working directory'),
        scenarios: z
          .array(z.enum(SCENARIO_IDS as [string, ...string[]]))
          .optional()
          .describe('Run only these scenarios'),
        reportPath: z.string().optional().describe('Also write the full JSON report here'),
        handlerPaths: z
          .array(z.string())
          .optional()
          .describe(
            'Files or directories (relative to cwd) to search for the lines to change; defaults to the whole project',
          ),
        scan: z
          .boolean()
          .optional()
          .describe('Set false to skip searching the project for code locations'),
      },
      outputSchema: summaryShape,
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    (args) => respond(() => runFromConfig(args as Parameters<typeof runFromConfig>[0])),
  );

  server.registerTool(
    'run_demo',
    {
      title: 'Run the built-in demo',
      description:
        'Run crash-lab against its built-in demo credits app. "broken" shows the typical AI-generated Stripe handler failing; "fixed" shows the same app done right. Needs no config. Use it to show what crash-lab checks before setting up a real config.',
      inputSchema: { mode: z.enum(['broken', 'fixed']).default('broken') },
      outputSchema: summaryShape,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ mode }) => respond(() => runDemo(mode)),
  );

  server.registerTool(
    'explain_report',
    {
      title: 'Explain a crash-lab report',
      description:
        'Read a JSON report produced by `webhook-crash-lab run --json <file>` (e.g. from CI) and return the failures in fix order, with concrete suggestions, why/fix hints and next steps. Pass handlerPaths to also get the likely lines to change.',
      inputSchema: {
        reportPath: z.string().optional(),
        report: z
          .union([z.string(), z.record(z.string(), z.unknown())])
          .optional()
          .describe('Report JSON, as text or object'),
        cwd: z.string().optional(),
        provider: z
          .enum(['stripe', 'github', 'razorpay', 'standard'])
          .optional()
          .describe('Signing scheme of the handler, used for the examples; defaults to stripe'),
        handlerPaths: z
          .array(z.string())
          .optional()
          .describe(
            'Files or directories to search for the lines to change; no search when omitted',
          ),
      },
      outputSchema: summaryShape,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => respond(() => explainReport(args)),
  );

  server.registerTool(
    'list_scenarios',
    {
      title: 'List crash-lab scenarios',
      description:
        'List every scenario crash-lab can run, with what it sends, why it matters in production, and how to fix a failure.',
      inputSchema: {},
      outputSchema: {
        scenarios: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            what: z.string(),
            why: z.string(),
            fix: z.string(),
            prerequisites: z.string(),
          }),
        ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => {
      const scenarios = listScenarios();
      return {
        content: [
          {
            type: 'text',
            text: scenarios
              .map(
                (s) => `${s.id}: ${s.what}\n  prerequisites: ${s.prerequisites}\n  fix: ${s.fix}`,
              )
              .join('\n'),
          },
        ],
        structuredContent: { scenarios },
      };
    },
  );

  server.registerTool(
    'init_config',
    {
      title: 'Create starter crash-lab config',
      description:
        'Write a starter crash-lab config file (same template as npx webhook-crash-lab init). Refuses to overwrite an existing file. Edit target, event, and adapter, then call run_crash_lab with the written path.',
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe('Config file path relative to cwd (default: crash-lab.config.mjs)'),
        cwd: z
          .string()
          .optional()
          .describe('Project directory; defaults to the server working directory'),
      },
      outputSchema: {
        path: z.string(),
        nextStep: z.string(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (args) => {
      try {
        const result = initConfig(args);
        return {
          content: [{ type: 'text' as const, text: `Wrote ${result.path}. ${result.nextStep}` }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: (err as Error).message }],
        };
      }
    },
  );

  return server;
}
