# vscode-pb — VS Code and VSCodium Extension Specification

`vscode-pb` is the thin editor client for `pb` (`pb lsp` and explicit `pb` CLI commands) across VS Code and VSCodium (`engines.vscode: ^1.90.0`). `pb` owns all Protocol Buffers, module, workspace, CEL rule, formatting, and code-generation semantics; `vscode-pb` owns editor presentation, TextMate syntax grammars, `pb lsp` process lifecycle, VS Code Test Explorer integration, and explicit user-triggered CLI commands/tasks.

## Ownership and non-mutation invariants

- **Zero semantic duplication:** `vscode-pb` never parses `.proto` descriptors, resolves module graphs, evaluates CEL rules, or formats files in TypeScript; all live analysis, navigation, document highlights, selection ranges, completion (including auto-imports, custom option and textformat aggregate completions, and dynamic YAML completions), hover, semantic tokens, folding, rename, quick fixes, and formatting flow over stdio JSON-RPC 2.0 to `pb lsp`.
- **No silent lockfile or disk mutation:** Background editor sessions never run `pb dep tidy`, `pb dep download`, or `pb generate` automatically. Explicit dependency/generation commands (`pb.dep.tidy`, `pb.dep.download`, `pb.generate`) resolve symlinks (`EvalExistingPath` parity), refuse with a clear error when `pb.lock` in the target root has unsaved editor buffer modifications rather than silently overwriting or ignoring the dirty buffer, and prompt to save dirty governed `pb.yaml` or `pb.work` buffers (including `pb.work` `use` members in unsaved `pb.work` buffers and explicit `--config` files) before invoking the CLI on disk.
- **Read-only external sources:** Cached external module files (`**/@v/*.dir/**`) and materialized Well-Known Types (`**/wkt/<hex>/**`) remain read-only (`0444` on disk and surfaced as read-only in the editor); `pb lsp` refuses rename or code-action edits targeting them, and explicit CLI commands invoked while viewing a cached file resolve against the open workspace folder rather than `$PBCACHE`.

## Language contributions and grammars

1. **`proto` (`*.proto`):**
   - Bracket auto-closing, comment toggling (`//` and `/* ... */`), folding markers, indentation rules, and TextMate syntax grammar covering `proto2`, `proto3`, and Protobuf Editions (`edition = "2023"` / `"2024"`+, `features.(...)`, `import public` / `import weak` / `import option`, `export` / `local` symbol visibility, services/RPCs, `oneof`, `map<K, V>`, `reserved`, `extensions`, custom options, and `// pb:ignore <RULE>` comment directives).
2. **`pb-yaml` (`pb.yaml`, `pb.work`, `pb.lock`):**
   - YAML language configuration and TextMate grammar routed exclusively to `pb lsp` (preventing generic YAML schema extensions from issuing conflicting diagnostics on `pb` manifests and lockfiles).
3. **`pb-rules-yaml` (`*.rules.yaml`, `*.test.yaml`):**
   - YAML grammar with embedded Common Expression Language (CEL) highlighting inside `cel:` and `replacement_cel:` scalar and block (`|` / `>`) expressions (including `rules[*].cel`, `functions[*].cel`, `message.cel`, and `rules[*].fix.replacement_cel`), highlighting CEL keywords, booleans/null, `params` / descriptor identifiers, functions, operators, strings, and numbers.

## Language server lifecycle (`pb lsp`)

- Spawns `<pb.path> lsp` over stdio (`Content-Length` framing), passing repeatable `-I <dir>` arguments from `pb.includePaths` and `--config <path>` from `pb.configPath` (resolving `${workspaceFolder}` tokens against the primary workspace folder when present).
- Dynamically serves multi-folder workspaces (`workspaceFolders`), monorepos with multiple `pb.yaml` / `pb.work` roots, and manifest-free `.proto` directories through a single `pb lsp` process.
- Synchronizes file create/rename/delete lifecycle and watched changes across `**/*.proto`, `**/pb.yaml`, `**/pb.work`, `**/pb.lock`, `**/*.rules.yaml`, `**/*_test.proto`, and `**/*.test.yaml`.
- Exposes `pb.restartServer` ("pb: Restart Language Server") to restart `pb lsp` cleanly on demand and automatically restarts when `pb.path`, `pb.includePaths`, or `pb.configPath` configuration changes. If `<pb.path>` cannot be spawned (`ENOENT`), surfaces an actionable notification with a shortcut to open extension settings.

## Rule Test Explorer and CodeLens integration

- Registers a `vscode.TestController` (`pbRuleTests`, label `"pb Rule Tests"`) discovering `**/*.rules.yaml`, `**/*_test.proto`, and `**/*.test.yaml` across workspace folders and extracting declared `rules[*].id` entries in `*.rules.yaml` as runnable child `TestItem`s.
- Executes file-level suites (`pb.test`) and single-rule targets (`pb.test.rule`) through `pb lsp`'s `workspace/executeCommand` over live editor snapshots (requiring no disk save prior to running rule tests).
- Intercepts CodeLens executions of `pb.test` and `pb.test.rule` through `LanguageClientOptions.middleware.executeCommand` while filtering extension-owned commands (`pb.dep.tidy`, `pb.dep.download`, `pb.generate`, `pb.check`, `pb.breaking`, `pb.restartServer`) out of `vscode-languageclient`'s `ExecuteCommandFeature` registration so server-advertised `executeCommandProvider.commands` never double-register against extension-owned command handlers, updating both the `pb` Output Channel and `TestController` run states from `TestCommandResult` (`{ passed, failed, cases: [{ SuiteFile, CaseName, Passed, Failures }] }`).

## Explicit CLI commands and VS Code Tasks

- **`pb.dep.tidy` ("pb: Tidy Dependencies")** and **`pb.dep.download` ("pb: Download Dependencies")**:
  - Invoked either from `pb lsp`'s `unpinned` Quick Fix CodeAction (which passes `projectRoot` as `arguments[0]`) or from the Command Palette (inferring the nearest ancestor `pb.work` or `pb.yaml` root from the active editor or workspace folder picker).
  - Refuses if `pb.lock` in `projectRoot` has unsaved editor buffer edits; prompts to save dirty `pb.yaml` / `pb.work` files first; executes `pb dep tidy` or `pb dep download`; logs stdout/stderr to the `pb` Output Channel; and notifies `pb lsp` of updated `pb.lock` / `pb.yaml` files so diagnostics refresh immediately.
- **`pb.generate` ("pb: Generate")**:
  - Runs `pb generate` in the resolved project root (refusing on dirty `pb.lock`) and streams output to the `pb` Output Channel.
- **`pb.check` ("pb: Check (Lint & Breaking)")**:
  - Runs `pb check` in the resolved project root and reports results in the `pb` Output Channel.
- **`pb.breaking` ("pb: Breaking Diff Against Baseline")**:
  - Prompts for a `--against <baseline>` Git ref, directory, or archive (defaulting to `pb.breakingBaseline` when configured, or running configured `breaking.against` when left empty), runs `pb breaking`, and populates a dedicated `pb breaking` `DiagnosticCollection` + Output Channel for one-click navigation to breaking findings.
- **Task Provider (`type: "pb"`):**
  - Contributes workspace tasks for `pb check`, `pb generate`, `pb test`, and `pb dep tidy`.
