import { execFile } from 'node:child_process';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  DidChangeWatchedFilesNotification,
  FileChangeType,
  LanguageClient,
} from 'vscode-languageclient/node';
import { readExtensionConfig } from './client.js';
import {
  appendCliContextArgs,
  collectGovernedManifestPaths,
  collectIncludeRootsForProject,
  discoverProjectRoot,
  evalExistingPath,
  expandWorkspaceVar,
  findDirtyLockConflict,
  isCachedReadOnlyPath,
  normalizeFsPathKey,
  parseCheckLineDiagnostic,
} from './core.js';

interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runPbCommand(
  pbPath: string,
  args: readonly string[],
  cwd: string,
  token?: vscode.CancellationToken,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      pbPath,
      [...args],
      { cwd, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(err);
          return;
        }
        const exitCode =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : err
              ? 1
              : 0;
        resolve({ code: exitCode, stdout, stderr });
      },
    );
    if (token) {
      const sub = token.onCancellationRequested(() => {
        child.kill('SIGTERM');
        sub.dispose();
      });
    }
  });
}

function resolveWorkspaceFolderForPath(fsPath: string): string | undefined {
  const wsFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath));
  if (wsFolder) {
    return wsFolder.uri.fsPath;
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

async function resolveTargetRoot(explicitRoot?: unknown): Promise<string | undefined> {
  if (typeof explicitRoot === 'string' && explicitRoot.trim().length > 0) {
    return evalExistingPath(explicitRoot.trim());
  }
  const activeUri = vscode.window.activeTextEditor?.document.uri;
  if (activeUri && activeUri.scheme === 'file' && !isCachedReadOnlyPath(activeUri.fsPath)) {
    const discovered = discoverProjectRoot(activeUri.fsPath);
    if (discovered) {
      return discovered;
    }
    return evalExistingPath(path.dirname(activeUri.fsPath));
  }
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    void vscode.window.showErrorMessage('Open a workspace folder or .proto / pb.yaml file first.');
    return undefined;
  }
  if (folders.length === 1) {
    return discoverProjectRoot(folders[0].uri.fsPath) ?? evalExistingPath(folders[0].uri.fsPath);
  }
  const picked = await vscode.window.showWorkspaceFolderPick({
    placeHolder: 'Select workspace folder for pb command',
  });
  if (!picked) {
    return undefined;
  }
  return discoverProjectRoot(picked.uri.fsPath) ?? evalExistingPath(picked.uri.fsPath);
}

/**
 * Ensures `pb.lock` has no unsaved editor edits (refusing silently conflicting disk writes)
 * and prompts to save dirty `pb.yaml` / `pb.work` manifests (including `pb.work` `use`
 * members and explicit `--config` files) before running a CLI operation.
 */
async function ensureCleanManifestAndLockState(
  targetRoot: string,
  opLabel: string,
  explicitConfigPath?: string,
): Promise<boolean> {
  const dirtyDocs = vscode.workspace.textDocuments.filter(
    (d) => d.isDirty && d.uri.scheme === 'file',
  );
  const lockConflict = findDirtyLockConflict(
    targetRoot,
    dirtyDocs.map((d) => d.uri.fsPath),
  );
  if (lockConflict) {
    void vscode.window.showErrorMessage(
      `Cannot run "${opLabel}": ${lockConflict} has unsaved editor changes. Save or revert pb.lock first.`,
    );
    return false;
  }

  const wantWorkKey = normalizeFsPathKey(path.join(targetRoot, 'pb.work'));
  const openWorkTexts = vscode.workspace.textDocuments
    .filter((d) => d.uri.scheme === 'file' && normalizeFsPathKey(d.uri.fsPath) === wantWorkKey)
    .map((d) => d.getText());

  const governedKeys = new Set(
    collectGovernedManifestPaths(targetRoot, explicitConfigPath, openWorkTexts).map((p) =>
      normalizeFsPathKey(p),
    ),
  );
  const dirtyManifests = dirtyDocs.filter((d) =>
    governedKeys.has(normalizeFsPathKey(d.uri.fsPath)),
  );
  if (dirtyManifests.length > 0) {
    const names = dirtyManifests
      .map((d) => path.relative(targetRoot, d.uri.fsPath) || path.basename(d.uri.fsPath))
      .join(', ');
    const choice = await vscode.window.showWarningMessage(
      `${names} has unsaved changes. Save before running "${opLabel}"?`,
      { modal: true },
      'Save and Run',
    );
    if (choice !== 'Save and Run') {
      return false;
    }
    for (const doc of dirtyManifests) {
      const saved = await doc.save();
      if (!saved) {
        return false;
      }
    }
  }
  return true;
}

async function notifyLockAndManifestChanged(
  client: LanguageClient | undefined,
  targetRoot: string,
  explicitConfigPath?: string,
): Promise<void> {
  if (!client) {
    return;
  }
  const governed = collectGovernedManifestPaths(targetRoot, explicitConfigPath);
  const uris = [
    vscode.Uri.file(path.join(targetRoot, 'pb.lock')).toString(),
    ...governed.map((p) => vscode.Uri.file(p).toString()),
  ];
  try {
    await client.sendNotification(DidChangeWatchedFilesNotification.type, {
      changes: uris.map((u) => ({ uri: u, type: FileChangeType.Changed })),
    });
  } catch {
    // Ignore if server is restarting.
  }
}

function populateDiagnosticsCollection(
  collection: vscode.DiagnosticCollection,
  rawOutput: string,
  targetRoot: string,
  includeRoots: readonly string[],
): number {
  collection.clear();
  const byFile = new Map<string, vscode.Diagnostic[]>();
  let count = 0;

  for (const line of rawOutput.split(/\r?\n/)) {
    const parsed = parseCheckLineDiagnostic(line, targetRoot, includeRoots);
    if (!parsed) {
      continue;
    }
    count++;
    const pos = new vscode.Position(parsed.line, parsed.column);
    const diag = new vscode.Diagnostic(
      new vscode.Range(pos, pos),
      parsed.message,
      parsed.severity === 'warning'
        ? vscode.DiagnosticSeverity.Warning
        : vscode.DiagnosticSeverity.Error,
    );
    diag.source = 'pb breaking';
    diag.code = parsed.rule;
    const list = byFile.get(parsed.filePath) ?? [];
    list.push(diag);
    byFile.set(parsed.filePath, list);
  }

  for (const [fsPath, list] of byFile) {
    collection.set(vscode.Uri.file(fsPath), list);
  }
  return count;
}

export function registerPbCommandsAndTasks(
  context: vscode.ExtensionContext,
  outputChannel: vscode.OutputChannel,
  getClient: () => LanguageClient | undefined,
): void {
  const breakingDiagnostics = vscode.languages.createDiagnosticCollection('pb-breaking');
  context.subscriptions.push(breakingDiagnostics);

  const runDepVerb = async (subverb: 'tidy' | 'download', explicitRoot?: unknown): Promise<void> => {
    const root = await resolveTargetRoot(explicitRoot);
    if (!root) {
      return;
    }
    const cfg = readExtensionConfig();
    const wsRoot = resolveWorkspaceFolderForPath(root);
    const expandedCfg = expandWorkspaceVar(cfg.configPath, wsRoot);
    const label = `pb dep ${subverb}`;
    if (!(await ensureCleanManifestAndLockState(root, label, expandedCfg))) {
      return;
    }
    const args = ['dep', subverb];

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Running ${label}...`,
        cancellable: true,
      },
      async (_progress, token) => {
        outputChannel.appendLine(`[vscode-pb] (${root}) $ ${cfg.pbPath} ${args.join(' ')}`);
        try {
          const res = await runPbCommand(cfg.pbPath, args, root, token);
          if (res.stdout.trim()) {
            outputChannel.appendLine(res.stdout.trimEnd());
          }
          if (res.stderr.trim()) {
            outputChannel.appendLine(res.stderr.trimEnd());
          }
          await notifyLockAndManifestChanged(getClient(), root, expandedCfg);
          if (res.code === 0) {
            void vscode.window.showInformationMessage(`${label} completed.`);
          } else {
            outputChannel.show(true);
            void vscode.window.showErrorMessage(`${label} failed (exit ${res.code}). See pb output.`);
          }
        } catch (err) {
          void vscode.window.showErrorMessage(
            `Failed to execute "${cfg.pbPath}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    );
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('pb.dep.tidy', (rootArg?: unknown) =>
      runDepVerb('tidy', rootArg),
    ),
    vscode.commands.registerCommand('pb.dep.download', (rootArg?: unknown) =>
      runDepVerb('download', rootArg),
    ),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('pb.generate', async () => {
      const root = await resolveTargetRoot();
      if (!root) {
        return;
      }
      const cfg = readExtensionConfig();
      const wsRoot = resolveWorkspaceFolderForPath(root);
      const expandedCfg = expandWorkspaceVar(cfg.configPath, wsRoot);
      if (!(await ensureCleanManifestAndLockState(root, 'pb generate', expandedCfg))) {
        return;
      }
      const args = ['generate'];
      appendCliContextArgs(args, cfg.includePaths, cfg.configPath, wsRoot);

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Running pb generate...',
          cancellable: true,
        },
        async (_progress, token) => {
          outputChannel.appendLine(`[vscode-pb] (${root}) $ ${cfg.pbPath} ${args.join(' ')}`);
          try {
            const res = await runPbCommand(cfg.pbPath, args, root, token);
            if (res.stdout.trim()) {
              outputChannel.appendLine(res.stdout.trimEnd());
            }
            if (res.stderr.trim()) {
              outputChannel.appendLine(res.stderr.trimEnd());
            }
            if (res.code === 0) {
              void vscode.window.showInformationMessage('pb generate completed.');
            } else {
              outputChannel.show(true);
              void vscode.window.showErrorMessage(
                `pb generate failed (exit ${res.code}). See pb output.`,
              );
            }
          } catch (err) {
            void vscode.window.showErrorMessage(
              `Failed to execute "${cfg.pbPath}": ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        },
      );
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('pb.check', async () => {
      const root = await resolveTargetRoot();
      if (!root) {
        return;
      }
      const cfg = readExtensionConfig();
      const wsRoot = resolveWorkspaceFolderForPath(root);
      const args = ['check'];
      appendCliContextArgs(args, cfg.includePaths, cfg.configPath, wsRoot);

      outputChannel.appendLine(`[vscode-pb] (${root}) $ ${cfg.pbPath} ${args.join(' ')}`);
      try {
        const res = await runPbCommand(cfg.pbPath, args, root);
        const combined = [res.stdout.trimEnd(), res.stderr.trimEnd()].filter(Boolean).join('\n');
        if (combined) {
          outputChannel.appendLine(combined);
        }
        if (res.code === 0) {
          void vscode.window.showInformationMessage('pb check passed with zero findings.');
        } else {
          outputChannel.show(true);
          void vscode.window.showWarningMessage('pb check reported findings. See pb output.');
        }
      } catch (err) {
        void vscode.window.showErrorMessage(
          `Failed to execute "${cfg.pbPath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('pb.breaking', async () => {
      const root = await resolveTargetRoot();
      if (!root) {
        return;
      }
      const cfg = readExtensionConfig();
      const wsRoot = resolveWorkspaceFolderForPath(root);
      const baseline = await vscode.window.showInputBox({
        title: 'pb: Breaking Diff Against Baseline',
        prompt:
          'Git ref, directory, or archive for --against (leave empty to use pb.yaml breaking.against)',
        value: cfg.breakingBaseline,
        placeHolder: 'main',
      });
      if (baseline === undefined) {
        return; // User cancelled prompt.
      }
      const args = ['breaking'];
      if (baseline.trim().length > 0) {
        args.push('--against', baseline.trim());
      }
      appendCliContextArgs(args, cfg.includePaths, cfg.configPath, wsRoot);

      const expandedIncs = cfg.includePaths
        .map((p) => expandWorkspaceVar(p, wsRoot))
        .filter((p) => p.length > 0);
      const expandedCfg = expandWorkspaceVar(cfg.configPath, wsRoot);
      const includeRoots = collectIncludeRootsForProject(root, expandedIncs, expandedCfg);

      outputChannel.appendLine(`[vscode-pb] (${root}) $ ${cfg.pbPath} ${args.join(' ')}`);
      try {
        const res = await runPbCommand(cfg.pbPath, args, root);
        const combined = [res.stdout.trimEnd(), res.stderr.trimEnd()].filter(Boolean).join('\n');
        if (combined) {
          outputChannel.appendLine(combined);
        }
        const count = populateDiagnosticsCollection(breakingDiagnostics, combined, root, includeRoots);
        if (res.code === 0) {
          void vscode.window.showInformationMessage('pb breaking passed with zero breaking changes.');
        } else {
          outputChannel.show(true);
          void vscode.window.showWarningMessage(
            count > 0
              ? `pb breaking reported ${count} breaking finding(s).`
              : `pb breaking failed (exit ${res.code}). See pb output.`,
          );
        }
      } catch (err) {
        void vscode.window.showErrorMessage(
          `Failed to execute "${cfg.pbPath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),
  );

  // Built-in VS Code Task Provider for `type: "pb"`.
  const taskSubcommands = ['check', 'generate', 'test', 'dep tidy'] as const;
  context.subscriptions.push(
    vscode.tasks.registerTaskProvider('pb', {
      provideTasks(): vscode.Task[] {
        const folders = vscode.workspace.workspaceFolders ?? [];
        const cfg = readExtensionConfig();
        const tasks: vscode.Task[] = [];
        for (const folder of folders) {
          for (const sub of taskSubcommands) {
            const subParts = sub.split(' ');
            const execution = new vscode.ProcessExecution(cfg.pbPath, subParts, {
              cwd: folder.uri.fsPath,
            });
            const task = new vscode.Task(
              { type: 'pb', subcommand: sub },
              folder,
              sub,
              'pb',
              execution,
            );
            if (sub === 'check' || sub === 'test') {
              task.group = vscode.TaskGroup.Test;
            } else if (sub === 'generate') {
              task.group = vscode.TaskGroup.Build;
            }
            tasks.push(task);
          }
        }
        return tasks;
      },
      resolveTask(task: vscode.Task): vscode.Task | undefined {
        const sub = task.definition.subcommand;
        if (typeof sub !== 'string' || !sub.trim()) {
          return undefined;
        }
        const cfg = readExtensionConfig();
        const folderScope =
          task.scope && typeof task.scope === 'object'
            ? (task.scope as vscode.WorkspaceFolder)
            : undefined;
        const wsFolderFsPath =
          folderScope?.uri.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        let cwd = wsFolderFsPath;
        if (typeof task.definition.cwd === 'string' && task.definition.cwd.trim()) {
          const expanded = expandWorkspaceVar(task.definition.cwd, wsFolderFsPath);
          cwd =
            wsFolderFsPath && !path.isAbsolute(expanded)
              ? path.resolve(wsFolderFsPath, expanded)
              : expanded;
        }
        const exec = new vscode.ProcessExecution(
          cfg.pbPath,
          sub.trim().split(/\s+/),
          cwd ? { cwd } : undefined,
        );
        return new vscode.Task(
          task.definition,
          task.scope ?? vscode.TaskScope.Workspace,
          sub,
          'pb',
          exec,
        );
      },
    }),
  );
}
