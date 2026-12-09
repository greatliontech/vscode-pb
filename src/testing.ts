import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ExecuteCommandRequest, LanguageClient } from 'vscode-languageclient/node';
import {
  extractRulesFromYaml,
  isCachedReadOnlyPath,
  isRuleSuiteFile,
  NormalizedTestResult,
  normalizeTestCommandResult,
} from './core.js';

interface ItemMeta {
  readonly kind: 'file' | 'rule';
  readonly fileUri: vscode.Uri;
  readonly ruleId?: string;
}

export class PbTestController implements vscode.Disposable {
  private readonly controller: vscode.TestController;
  private readonly meta = new WeakMap<vscode.TestItem, ItemMeta>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly outputChannel: vscode.OutputChannel;
  private readonly getClient: () => LanguageClient | undefined;

  public constructor(
    outputChannel: vscode.OutputChannel,
    getClient: () => LanguageClient | undefined,
  ) {
    this.outputChannel = outputChannel;
    this.getClient = getClient;
    this.controller = vscode.tests.createTestController('pbRuleTests', 'pb Rule Tests');
    this.controller.resolveHandler = async (item) => {
      if (!item) {
        await this.discoverAllWorkspaceTests();
      } else {
        const m = this.meta.get(item);
        if (m && m.kind === 'file') {
          await this.syncFileItem(m.fileUri);
        }
      }
    };
    this.controller.createRunProfile(
      'Run pb Rule Tests',
      vscode.TestRunProfileKind.Run,
      async (request, token) => {
        await this.runTestRequest(request, token);
      },
      true,
    );

    const watcher = vscode.workspace.createFileSystemWatcher(
      '**/{*.rules.yaml,*_test.proto,*.test.yaml}',
    );
    this.disposables.push(
      watcher,
      watcher.onDidCreate((uri) => void this.syncFileItem(uri)),
      watcher.onDidChange((uri) => void this.syncFileItem(uri)),
      watcher.onDidDelete((uri) => this.removeFileItem(uri)),
      vscode.workspace.onDidOpenTextDocument((doc) => {
        if (
          doc.uri.scheme === 'file' &&
          isRuleSuiteFile(doc.uri.fsPath) &&
          !isCachedReadOnlyPath(doc.uri.fsPath)
        ) {
          void this.syncFileItem(doc.uri, doc.getText());
        }
      }),
      vscode.workspace.onDidChangeTextDocument((ev) => {
        if (
          ev.document.uri.scheme === 'file' &&
          isRuleSuiteFile(ev.document.uri.fsPath) &&
          !isCachedReadOnlyPath(ev.document.uri.fsPath)
        ) {
          void this.syncFileItem(ev.document.uri, ev.document.getText());
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.discoverAllWorkspaceTests();
      }),
    );
  }

  public async discoverAllWorkspaceTests(): Promise<void> {
    const uris = await vscode.workspace.findFiles(
      '**/{*.rules.yaml,*_test.proto,*.test.yaml}',
      '**/{node_modules,.git}/**',
    );
    const keepIds = new Set<string>();
    for (const uri of uris) {
      if (isCachedReadOnlyPath(uri.fsPath)) {
        continue;
      }
      const item = await this.syncFileItem(uri);
      if (item) {
        keepIds.add(item.id);
      }
    }
    const staleIds: string[] = [];
    this.controller.items.forEach((item) => {
      if (!keepIds.has(item.id)) {
        staleIds.push(item.id);
      }
    });
    for (const id of staleIds) {
      this.controller.items.delete(id);
    }
  }

  private async syncFileItem(
    uri: vscode.Uri,
    textOverride?: string,
  ): Promise<vscode.TestItem | undefined> {
    if (
      uri.scheme !== 'file' ||
      !isRuleSuiteFile(uri.fsPath) ||
      isCachedReadOnlyPath(uri.fsPath)
    ) {
      return undefined;
    }
    const id = uri.toString();
    const relLabel = vscode.workspace.asRelativePath(uri, false);
    let fileItem = this.controller.items.get(id);
    if (!fileItem) {
      fileItem = this.controller.createTestItem(id, relLabel, uri);
      this.controller.items.add(fileItem);
    }
    this.meta.set(fileItem, { kind: 'file', fileUri: uri });

    if (uri.fsPath.endsWith('.rules.yaml')) {
      let content = textOverride;
      if (content === undefined) {
        const openDoc = vscode.workspace.textDocuments.find(
          (d) => d.uri.toString() === uri.toString(),
        );
        if (openDoc) {
          content = openDoc.getText();
        } else {
          try {
            content = await fs.readFile(uri.fsPath, 'utf8');
          } catch {
            this.removeFileItem(uri);
            return undefined;
          }
        }
      }
      const discovered = extractRulesFromYaml(content);
      const nextChildren: vscode.TestItem[] = [];
      for (const r of discovered) {
        const childId = `${id}#${r.id}`;
        const child = this.controller.createTestItem(childId, r.id, uri);
        child.range = new vscode.Range(
          new vscode.Position(r.line, 0),
          new vscode.Position(r.line, 0),
        );
        this.meta.set(child, { kind: 'rule', fileUri: uri, ruleId: r.id });
        nextChildren.push(child);
      }
      fileItem.children.replace(nextChildren);
    } else {
      fileItem.children.replace([]);
    }
    return fileItem;
  }

  private removeFileItem(uri: vscode.Uri): void {
    this.controller.items.delete(uri.toString());
  }

  private async runTestRequest(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const client = this.getClient();
    if (!client) {
      void vscode.window.showErrorMessage('pb Language Server is not running.');
      return;
    }

    const run = this.controller.createTestRun(request);
    const queue: vscode.TestItem[] = [];
    if (request.include) {
      queue.push(...request.include);
    } else {
      await this.discoverAllWorkspaceTests();
      this.controller.items.forEach((item) => queue.push(item));
    }

    const excludeSet = new Set(request.exclude ?? []);
    try {
      for (const item of queue) {
        if (token.isCancellationRequested || excludeSet.has(item)) {
          continue;
        }
        await this.executeSingleItem(client, run, item, token);
      }
    } finally {
      run.end();
    }
  }

  private async executeSingleItem(
    client: LanguageClient,
    run: vscode.TestRun,
    item: vscode.TestItem,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const m = this.meta.get(item);
    if (!m) {
      return;
    }
    run.started(item);
    const startMs = Date.now();

    const command = m.kind === 'rule' && m.ruleId ? 'pb.test.rule' : 'pb.test';
    const args =
      m.kind === 'rule' && m.ruleId
        ? [m.fileUri.toString(), m.ruleId]
        : [m.fileUri.toString()];

    try {
      const raw = await client.sendRequest(
        ExecuteCommandRequest.type,
        { command, arguments: args },
        token,
      );
      const res = normalizeTestCommandResult(raw);
      const elapsed = Date.now() - startMs;
      this.recordResultOnRun(run, item, res, elapsed);
      this.logResult(command, args, res);
    } catch (err) {
      const elapsed = Date.now() - startMs;
      const msg = err instanceof Error ? err.message : String(err);
      run.errored(item, new vscode.TestMessage(msg), elapsed);
      this.outputChannel.appendLine(`[pb test] Error running ${command}: ${msg}`);
    }
  }

  private recordResultOnRun(
    run: vscode.TestRun,
    item: vscode.TestItem,
    res: NormalizedTestResult,
    elapsed: number,
  ): void {
    if (res.failed === 0) {
      run.passed(item, elapsed);
      item.children.forEach((child) => run.passed(child));
      return;
    }

    const messages: vscode.TestMessage[] = [];
    for (const c of res.cases) {
      if (!c.passed) {
        const header = c.caseName
          ? `${path.basename(c.suiteFile)} (${c.caseName})`
          : path.basename(c.suiteFile);
        const detail =
          c.failures.length > 0
            ? `${header}:\n  ${c.failures.join('\n  ')}`
            : `${header}: failed`;
        const tm = new vscode.TestMessage(detail);
        if (item.uri) {
          tm.location = new vscode.Location(item.uri, item.range ?? new vscode.Position(0, 0));
        }
        messages.push(tm);
      }
    }
    if (messages.length === 0) {
      messages.push(new vscode.TestMessage(`${res.failed} rule test case(s) failed.`));
    }
    run.failed(item, messages, elapsed);
  }

  /**
   * Formats and records results when `pb.test` or `pb.test.rule` is triggered via CodeLens (`middleware.executeCommand`).
   */
  public async recordCodeLensExecution(
    command: string,
    args: unknown[],
    rawResult: unknown,
  ): Promise<void> {
    const res = normalizeTestCommandResult(rawResult);
    this.logResult(command, args, res);

    const rawUri = typeof args[0] === 'string' ? args[0] : undefined;
    const ruleId = typeof args[1] === 'string' ? args[1] : undefined;
    if (rawUri) {
      const uri = vscode.Uri.parse(rawUri);
      const fileItem = await this.syncFileItem(uri);
      if (fileItem) {
        const targetItem =
          command === 'pb.test.rule' && ruleId
            ? fileItem.children.get(`${fileItem.id}#${ruleId}`) ?? fileItem
            : fileItem;
        const run = this.controller.createTestRun(
          new vscode.TestRunRequest([targetItem]),
          undefined,
          false,
        );
        try {
          this.recordResultOnRun(run, targetItem, res, 0);
        } finally {
          run.end();
        }
      }
    }

    const scopeLabel = ruleId
      ? `${ruleId}`
      : rawUri
        ? path.basename(vscode.Uri.parse(rawUri).fsPath)
        : command;
    if (res.failed === 0) {
      void vscode.window.showInformationMessage(
        `pb test (${scopeLabel}): ${res.passed} passed.`,
      );
    } else {
      void vscode.window
        .showWarningMessage(
          `pb test (${scopeLabel}): ${res.failed} failed, ${res.passed} passed.`,
          'Show Output',
        )
        .then((action) => {
          if (action === 'Show Output') {
            this.outputChannel.show(true);
          }
        });
    }
  }

  private logResult(command: string, args: unknown[], res: NormalizedTestResult): void {
    this.outputChannel.appendLine(
      `[${command}] ${args.map(String).join(' ')} -> ${res.passed} passed, ${res.failed} failed`,
    );
    for (const c of res.cases) {
      if (!c.passed) {
        for (const f of c.failures) {
          this.outputChannel.appendLine(`  FAIL ${c.suiteFile} (${c.caseName}): ${f}`);
        }
      }
    }
  }

  public dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.controller.dispose();
  }
}
