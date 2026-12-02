# vscode-pb

Protocol Buffers, `pb.yaml` / `pb.work` / `pb.lock`, and CEL rule-authoring (`*.rules.yaml`, `*.test.yaml`) support for VS Code and VSCodium, powered by `pb lsp`.

## Features

- **Live Protobuf & Editions intelligence (`pb lsp`):** Diagnostics, Go to Definition (including into cached dependencies and read-only `google/protobuf/*.proto` Well-Known Types), Find References, Document Highlights, Selection Ranges, Hover (signatures, wire tags, resolved Editions features, comments), Completion (auto-imports, descriptor-driven custom options & textformat aggregates, and dynamic `pb.yaml` / `*.rules.yaml` completions), Document & Workspace Symbols, Semantic Tokens, Folding, Canonical Formatting (`pb fmt`), Safe Cross-File Symbol & Package Rename, and Quick Fixes (`fix` replacements, `// pb:ignore`, missing-import insertion, unused-import removal, next available field number, and `pb dep tidy` / `pb dep download` actions).
- **CEL Rule Authoring & Test Explorer:** Syntax highlighting for `*.rules.yaml` with embedded CEL highlighting inside `cel:` blocks, CodeLens actions (`Run rule tests` / `Run test <ID>`), and native VS Code Test Explorer integration running `pb.test` and `pb.test.rule` over unsaved editor buffers.
- **Explicit Project Commands & Tasks:** `pb: Tidy Dependencies`, `pb: Download Dependencies`, `pb: Generate`, `pb: Check (Lint & Breaking)`, `pb: Breaking Diff Against Baseline`, `pb: Restart Language Server`, and built-in `pb` VS Code Tasks.

## Requirements

Install `pb` on your `PATH` (or configure `"pb.path"` in VS Code / VSCodium settings).

## Extension Settings

| Setting | Default | Description |
| :--- | :--- | :--- |
| `pb.path` | `"pb"` | Path or command name of the `pb` executable. |
| `pb.includePaths` | `[]` | Repeatable `-I` include directories passed to `pb lsp` for manifest-free `.proto` workspaces. |
| `pb.configPath` | `""` | Optional `--config` path to an explicit `pb.yaml` file passed to `pb lsp` and CLI commands. |
| `pb.breakingBaseline` | `""` | Optional default `--against` baseline ref/path pre-filled by `pb: Breaking Diff Against Baseline`. |

## Development & Verification

```sh
npm ci
npm run check
npm test
```
