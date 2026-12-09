import * as vscode from 'vscode';
import {
  ExecuteCommandRequest,
  ExecuteCommandSignature,
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
} from 'vscode-languageclient/node';
import {
  buildLspArgs,
  ExtensionConfig,
  filterServerExecuteCommands,
  isCachedReadOnlyPath,
} from './core.js';

export type ExecuteCommandInterceptor = (
  command: string,
  args: unknown[],
  next: ExecuteCommandSignature,
) => Promise<unknown>;

export function readExtensionConfig(): ExtensionConfig {
  const cfg = vscode.workspace.getConfiguration('pb');
  return {
    pbPath: cfg.get<string>('path', 'pb') || 'pb',
    includePaths: cfg.get<string[]>('includePaths', []) ?? [],
    configPath: cfg.get<string>('configPath', '') ?? '',
    breakingBaseline: cfg.get<string>('breakingBaseline', '') ?? '',
  };
}

export class PbClientManager implements vscode.Disposable {
  private client: LanguageClient | undefined;
  private watchers: vscode.FileSystemWatcher[] = [];
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly outputChannel: vscode.OutputChannel;
  private readonly statusItem: vscode.StatusBarItem;
  private readonly onExecuteCommand: ExecuteCommandInterceptor;

  public constructor(
    outputChannel: vscode.OutputChannel,
    onExecuteCommand: ExecuteCommandInterceptor,
  ) {
    this.outputChannel = outputChannel;
    this.onExecuteCommand = onExecuteCommand;
    this.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusItem.name = 'pb Language Server';
    this.statusItem.command = 'pb.restartServer';
  }

  public getClient(): LanguageClient | undefined {
    return this.client;
  }

  private enqueue(op: () => Promise<void>): Promise<void> {
    const next = this.lifecycleQueue.then(op, op);
    this.lifecycleQueue = next.catch(() => undefined);
    return next;
  }

  public start(): Promise<void> {
    return this.enqueue(() => this.doStart());
  }

  public restart(): Promise<void> {
    this.outputChannel.appendLine('[vscode-pb] Restarting pb lsp...');
    return this.enqueue(() => this.doStart());
  }

  public stop(): Promise<void> {
    return this.enqueue(() => this.doStop());
  }

  private disposeWatchers(): void {
    for (const w of this.watchers) {
      w.dispose();
    }
    this.watchers = [];
  }

  private async doStart(): Promise<void> {
    await this.doStop();
    if (this.disposed) {
      return;
    }

    const cfg = readExtensionConfig();
    const primaryFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const args = buildLspArgs(cfg.includePaths, cfg.configPath, primaryFolder);

    // Omit `transport` on Executable ServerOptions: vscode-languageclient already
    // communicates over stdio by default and appends an unsupported `--stdio` flag
    // whenever `transport: TransportKind.stdio` is set explicitly.
    const serverOptions: ServerOptions = {
      command: cfg.pbPath,
      args,
      options: primaryFolder ? { cwd: primaryFolder } : undefined,
    };

    const fileWatchers = [
      vscode.workspace.createFileSystemWatcher('**/*.proto'),
      vscode.workspace.createFileSystemWatcher('**/pb.yaml'),
      vscode.workspace.createFileSystemWatcher('**/pb.work'),
      vscode.workspace.createFileSystemWatcher('**/pb.lock'),
      vscode.workspace.createFileSystemWatcher('**/*.rules.yaml'),
      vscode.workspace.createFileSystemWatcher('**/*.test.yaml'),
    ];
    this.watchers = fileWatchers;

    const clientOptions: LanguageClientOptions = {
      documentSelector: [
        { scheme: 'file', language: 'proto' },
        { scheme: 'file', language: 'pb-yaml' },
        { scheme: 'file', language: 'pb-rules-yaml' },
      ],
      outputChannel: this.outputChannel,
      synchronize: {
        fileEvents: fileWatchers,
      },
      middleware: {
        executeCommand: async (command, cmdArgs, next) => {
          return this.onExecuteCommand(command, cmdArgs, next);
        },
      },
    };

    const instance = new LanguageClient('pb', 'pb Language Server', serverOptions, clientOptions);
    const execFeature = instance.getFeature(ExecuteCommandRequest.method);
    const rawRegister = execFeature.register.bind(execFeature);
    execFeature.register = (data) => {
      rawRegister({
        ...data,
        registerOptions: {
          ...data.registerOptions,
          commands: filterServerExecuteCommands(data.registerOptions?.commands),
        },
      });
    };
    this.client = instance;
    this.statusItem.text = '$(sync~spin) pb';
    this.statusItem.tooltip = 'Starting pb lsp...';
    this.statusItem.show();

    try {
      await instance.start();
      if (this.disposed) {
        await this.doStop();
        return;
      }
      this.statusItem.text = '$(check) pb';
      this.statusItem.tooltip = `pb lsp running (${cfg.pbPath} ${args.join(' ')}) — click to restart`;
    } catch (err) {
      this.client = undefined;
      this.disposeWatchers();
      if (this.disposed) {
        return;
      }
      this.statusItem.text = '$(error) pb';
      const detail = err instanceof Error ? err.message : String(err);
      this.statusItem.tooltip = `pb lsp failed to start: ${detail}`;
      this.outputChannel.appendLine(`[vscode-pb] Failed to start "${cfg.pbPath} ${args.join(' ')}": ${detail}`);
      void vscode.window
        .showErrorMessage(
          `Failed to start pb language server ("${cfg.pbPath}"). Ensure pb is installed on PATH or set "pb.path".`,
          'Open Settings',
        )
        .then((choice) => {
          if (choice === 'Open Settings') {
            return vscode.commands.executeCommand('workbench.action.openSettings', 'pb.path');
          }
          return undefined;
        });
    }
  }

  private async doStop(): Promise<void> {
    const active = this.client;
    this.client = undefined;
    try {
      if (active) {
        await active.stop();
      }
    } catch (err) {
      this.outputChannel.appendLine(
        `[vscode-pb] Error while stopping pb lsp: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.disposeWatchers();
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.statusItem.dispose();
    void this.stop();
  }
}

/**
 * Displays a clear read-only status indicator when navigating into materialized `pb` cache files (`@v/*.dir` or `wkt`).
 */
export function registerReadOnlyCacheIndicator(context: vscode.ExtensionContext): void {
  const roBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  roBar.text = '$(lock) pb Read-Only Dependency';
  roBar.tooltip = 'Materialized read-only file from the local pb module/WKT cache';
  context.subscriptions.push(roBar);

  const update = (editor: vscode.TextEditor | undefined): void => {
    if (
      editor &&
      editor.document.uri.scheme === 'file' &&
      isCachedReadOnlyPath(editor.document.uri.fsPath)
    ) {
      roBar.show();
    } else {
      roBar.hide();
    }
  };
  update(vscode.window.activeTextEditor);
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(update));
}
