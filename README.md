# vscode-pb

Protocol Buffers (`proto2`, `proto3`, Editions), `pb.yaml` / `pb.work` / `pb.lock`, and CEL rule-authoring (`*.rules.yaml`, `*.test.yaml`) support for VS Code and VSCodium, powered natively by `pb lsp`.

## Features

- **Live Protobuf & Editions intelligence (`pb lsp`):** Diagnostics, Go to Definition (including into cached dependencies and read-only `google/protobuf/*.proto` Well-Known Types), Find References, Document Highlights, Selection Ranges, Hover (signatures, wire tags, resolved Editions features, comments), Completion (auto-imports, descriptor-driven custom options & textformat aggregates, and dynamic `pb.yaml` / `*.rules.yaml` completions), Document & Workspace Symbols, Semantic Tokens, Folding, Canonical Formatting (`pb fmt`), and Safe Cross-File Symbol & Package Rename.
- **Quick Fixes & Refactorings:** Apply deterministic CEL `fix` replacements, insert `// pb:ignore <RULE>` suppressions, add missing imports, remove unused imports, suggest the next available field number, and trigger `pb dep tidy` / `pb dep download` when dependencies are unpinned.
- **CEL Rule Authoring, CodeLens & Test Explorer:** Dedicated TextMate grammars (`proto`, `pb-yaml`, `pb-rules-yaml`) with embedded CEL highlighting inside `cel:` and `replacement_cel:` expressions, inline CodeLens (`Run rule tests` / `Run test <ID>`), and native VS Code Test Explorer integration running `pb.test` and `pb.test.rule` over live unsaved buffers.
- **Read-Only Cache Indicator:** Displays a `pb Read-Only Dependency` status bar badge whenever you navigate into materialized `@v/*.dir` module cache files or embedded `wkt` sources.

## Requirements

- VS Code or VSCodium `>= 1.90.0`
- `pb` installed on `PATH` (or configured via `"pb.path"` in settings) — see [`greatliontech/pb`](https://github.com/greatliontech/pb)

## Installation

Download `vscode-pb-<version>.vsix` (and optional `checksums.txt`) from [GitHub Releases](https://github.com/greatliontech/vscode-pb/releases), verify the SHA-256 digest, and install it:

```sh
sha256sum -c checksums.txt
code --install-extension vscode-pb-<version>.vsix
# Or for VSCodium:
codium --install-extension vscode-pb-<version>.vsix
```

You can also install from the editor UI: open **Extensions** (`Ctrl+Shift+X` / `Cmd+Shift+X`), click the `...` menu, and choose **Install from VSIX...**.

## Extension Settings

| Setting | Default | Description |
| :--- | :--- | :--- |
| `pb.path` | `"pb"` | Path or command name of the `pb` executable. |
| `pb.includePaths` | `[]` | Repeatable `-I` include directories passed to `pb lsp` for manifest-free `.proto` workspaces. |
| `pb.configPath` | `""` | Optional `--config` path to an explicit `pb.yaml` file passed to `pb lsp` and CLI commands. |
| `pb.breakingBaseline` | `""` | Optional default `--against` baseline ref, directory, or archive pre-filled by `pb: Breaking Diff Against Baseline`. |

Changing `pb.path`, `pb.includePaths`, or `pb.configPath` restarts `pb lsp` automatically.

## Commands & Tasks

Run from the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`):

- `pb: Check (Lint & Breaking)` (`pb.check`) — run `pb check` in the governing project root
- `pb: Breaking Diff Against Baseline` (`pb.breaking`) — prompt for `--against` (defaulting to `pb.breakingBaseline`) and run `pb breaking`
- `pb: Generate` (`pb.generate`) — run `pb generate`
- `pb: Tidy Dependencies` (`pb.dep.tidy`) — run `pb dep tidy` and refresh `pb lsp`
- `pb: Download Dependencies` (`pb.dep.download`) — run `pb dep download` and refresh `pb lsp`
- `pb: Restart Language Server` (`pb.restartServer`) — restart `pb lsp` (also triggered by clicking the `pb` status bar item)

Built-in VS Code tasks of `"type": "pb"` support `"subcommand"` values `"check"`, `"generate"`, `"test"`, and `"dep tidy"` (with optional `"cwd"`).

## Troubleshooting

- **`Failed to start pb language server`:** Verify `pb version` works in your shell, or set `"pb.path"` to the absolute path of your `pb` binary (GUI launches on macOS/Linux sometimes omit `~/.local/bin` or `~/go/bin` from `PATH`).
- **Inspecting LSP logs:** Open the **Output** panel (`View → Output`) and select **`pb`** from the channel dropdown.
- **`pb.dep.tidy` / Quick Fix does not see edits:** Save `pb.yaml` / `.proto` buffers before running `pb: Tidy Dependencies` or the unpinned-dependency Quick Fix — `pb lsp` evaluates passively over unsaved in-memory buffers and only runs disk-mutating `pb dep` commands on saved files.
- **Manifest-free `.proto` folders:** Set `"pb.includePaths"` (relative to the workspace folder or absolute) so `pb lsp` resolves imports identically to `pb build -I ...`.

## Development & Verification

```sh
npm ci
npm run check
npm test
# Real VS Code Extension Host E2E tests (use xvfb-run -a on headless Linux):
npm run test:e2e
# Or via Task:
task check
```

## License

Apache-2.0 — see [LICENSE](LICENSE).
