# Changelog

## 0.4.0 (2026-12-24)

- Add `init_config` MCP tool (and `initConfig()` export) to write the starter `crash-lab.config.mjs` without overwriting an existing file (#1).
- Add `prerequisites` to `list_scenarios` structured output and text output so callers know which config fields each scenario needs before running (#2).
- Refresh lockfile so transitive `hono` resolves to `>= 4.13.26` (clears GHSA-fchq-xxfc-3c5m).

## 0.3.0 (2026-11-29)

- Every failure now has `suggestions[]`: concrete changes derived from the run itself, each with a `kind`, what the deliveries showed, what to change and an example for the config's provider. For example, sequential duplicates passing while parallel copies fail is reported as a check then insert race, and a correctly signed event rejected with 4xx points at the JSON body parser.
- `run_crash_lab` searches the project (or `handlerPaths`) for files that look like webhook handlers and attaches the lines that probably need each change. It is pattern matching, so the result lists `scannedFiles`, and `scan: false` turns it off. `explain_report` accepts `provider` and `handlerPaths` for the same output from a CI report.
- Uses webhook-crash-lab 0.4.0: the new `retry-after-failure` scenario (fixed between the duplicate checks and ordering) and the `razorpay` and `standard` providers.
- README: a suggestions table, a comparison with the CLI, webhook-chaos, the Stripe CLI and eslint-plugin-webhook-safety, and install pins at 0.3.0. The skill tells agents to start from the suggestions.

## 0.2.5 (2026-11-11)

- The server now reports its real version to MCP clients. It was stuck at 0.2.2 since that release. The Claude plugin manifest version is fixed too, and a test keeps both equal to the package version.
- Updates @modelcontextprotocol/sdk to 1.32.2 and webhook-crash-lab to 0.3.3 in the lockfile. This also pulls body-parser 2.4.0, which fixes GHSA-27r3-jxmh-p828 (DoS through trailing bytes after a compressed body).
- README, install links, `.mcp.json` and `server.json` point at 0.2.5.

## 0.2.4 (2026-10-25)

- README, VS Code/Cursor install links and `.mcp.json` pin `npx` to an exact version; README explains how to update. A test keeps the pins equal to the package version.

## 0.2.3 (2026-10-23)

- npm metadata: shorter description, focused keywords, homepage/bugs links; README links sibling packages.
- Adds `mcpName` and `server.json` for the official MCP Registry.

## 0.2.0 (2026-10-22)

- `run_crash_lab` accepts TypeScript configs (`.ts`/`.mts`/`.cts`) by delegating config loading to
  webhook-crash-lab 0.3.0; jiti is bundled so this works on Node 20 too.

## 0.1.0 (2026-10-22)

- MCP server with `run_crash_lab`, `run_demo`, `explain_report`, `list_scenarios`.
- Claude Code plugin (manifest, marketplace, skill, `.mcp.json`) and Codex skill + AGENTS.md snippet.
