import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildLspArgs,
  extractRulesFromYaml,
  filterServerExecuteCommands,
  isCachedReadOnlyPath,
  normalizeTestCommandResult,
} from '../out/core.js';
import { resolvePbBinary } from './pb-bin.mjs';

test('resolvePbBinary enforces authoritative PB_BIN, cross-platform path rules, and CWD directory safety', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-pb-bin-'));
  try {
    fs.mkdirSync(path.join(tmp, 'pb'));
    fs.writeFileSync(path.join(tmp, 'pb-file'), 'not-executable', 'utf8');

    assert.throws(
      () => resolvePbBinary({ allowMissing: true, env: { PB_BIN: '/nonexistent/pb-binary' }, cwd: tmp }),
      /Configured PB_BIN="\/nonexistent\/pb-binary"/,
    );
    assert.throws(
      () => resolvePbBinary({ allowMissing: true, env: { PB_BIN: './nonexistent/pb-binary' }, cwd: tmp }),
      (err) => err instanceof Error && err.message.includes(path.join(tmp, 'nonexistent', 'pb-binary')),
    );

    // A directory named `pb` in cwd must never hijack bare `PB_BIN=pb` on POSIX or Windows.
    for (const platform of ['linux', 'win32']) {
      assert.throws(
        () => resolvePbBinary({ allowMissing: true, env: { PB_BIN: 'pb', PATH: '' }, cwd: tmp, platform }),
        /Configured PB_BIN="pb" \(resolved: pb\) failed:/,
      );
    }

    // A bare regular file in cwd stays a PATH lookup on POSIX, but resolves against cwd on Windows.
    assert.throws(
      () => resolvePbBinary({ allowMissing: true, env: { PB_BIN: 'pb-file', PATH: '' }, cwd: tmp, platform: 'linux' }),
      /Configured PB_BIN="pb-file" \(resolved: pb-file\) failed:/,
    );
    assert.throws(
      () => resolvePbBinary({ allowMissing: true, env: { PB_BIN: 'pb-file', PATH: '' }, cwd: tmp, platform: 'win32' }),
      (err) => err instanceof Error && err.message.includes(`(resolved: ${path.join(tmp, 'pb-file')})`),
    );

    // Hermetic positive PATH lookup: bare `PB_BIN=pb` resolves via PATH even when `./pb/` directory exists in cwd.
    if (process.platform !== 'win32') {
      const binDir = path.join(tmp, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const stub = path.join(binDir, 'pb');
      fs.writeFileSync(stub, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      assert.equal(
        resolvePbBinary({ env: { PB_BIN: 'pb', PATH: binDir }, cwd: tmp, platform: 'linux' }),
        'pb',
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

class StdioJsonRpcClient {
  constructor(proc) {
    this.proc = proc;
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.diagnosticsByUri = new Map();
    this.diagnosticVersionByUri = new Map();
    this.diagWaiters = [];

    proc.stdout.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
  }

  drain() {
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        return;
      }
      const header = this.buffer.subarray(0, headerEnd).toString('ascii');
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        throw new Error(`Missing Content-Length in header: ${header}`);
      }
      const len = Number.parseInt(m[1], 10);
      const total = headerEnd + 4 + len;
      if (this.buffer.length < total) {
        return;
      }
      const body = this.buffer.subarray(headerEnd + 4, total).toString('utf8');
      this.buffer = this.buffer.subarray(total);
      const msg = JSON.parse(body);
      this.handleMessage(msg);
    }
  }

  handleMessage(msg) {
    if (msg.id !== undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
      const waiter = this.pending.get(msg.id);
      if (waiter) {
        this.pending.delete(msg.id);
        if (msg.error) {
          waiter.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        } else {
          waiter.resolve(msg.result);
        }
      }
      return;
    }
    if (msg.id !== undefined && msg.method) {
      // Server->client request (e.g. client/registerCapability).
      this.sendRaw({ jsonrpc: '2.0', id: msg.id, result: null });
      return;
    }
    if (msg.method === 'textDocument/publishDiagnostics') {
      this.diagnosticsByUri.set(msg.params.uri, msg.params.diagnostics ?? []);
      this.diagnosticVersionByUri.set(msg.params.uri, msg.params.version);
      const waiters = this.diagWaiters.splice(0);
      for (const w of waiters) {
        w();
      }
    }
  }

  sendRaw(payload) {
    const json = Buffer.from(JSON.stringify(payload), 'utf8');
    const header = Buffer.from(`Content-Length: ${json.length}\r\n\r\n`, 'ascii');
    this.proc.stdin.write(Buffer.concat([header, json]));
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.sendRaw({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this.sendRaw({ jsonrpc: '2.0', method, params });
  }

  async waitForDiagnostics(predicate, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate(this.diagnosticsByUri)) {
        return;
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 100);
        this.diagWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    throw new Error(`Timed out waiting for diagnostics; current=${JSON.stringify([...this.diagnosticsByUri])}`);
  }
}

test('live pb lsp protocol integration matches vscode-pb client, CodeAction, WKT, and Test Explorer contracts', async (t) => {
  const pbBin = resolvePbBinary({ allowMissing: true });
  if (!pbBin) {
    assert.ok(!process.env.CI, 'pb binary must be present on PATH in CI');
    t.skip('pb binary not installed on host');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-pb-lsp-'));
  const cacheDir = path.join(tmp, 'custom_pbcache');
  const wsDir = path.join(tmp, 'workspace');
  fs.mkdirSync(path.join(wsDir, 'acme', 'v1'), { recursive: true });

  const pbYamlPath = path.join(wsDir, 'pb.yaml');
  fs.writeFileSync(
    pbYamlPath,
    [
      'module: github.com/acme/demo',
      'deps:',
      '  github.com/example/unpinned: v1.0.0',
      'lint:',
      '  rulesets:',
      '    - path: ./rules',
      '      alias: custom',
      '  enable:',
      '    - custom:MSG_PASCAL',
      '',
    ].join('\n'),
  );

  const rulesDir = path.join(wsDir, 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  const rulesFile = path.join(rulesDir, 'style.rules.yaml');
  const rulesContent = [
    'celEnv: 1',
    'rules:',
    '  - id: MSG_PASCAL',
    '    kind: lint',
    '    target: message',
    '    severity: error',
    '    cel: case(message.name, \'pascal\') == message.name',
    '    message: message names must be PascalCase',
    '',
  ].join('\n');
  fs.writeFileSync(rulesFile, rulesContent);

  const testYamlFile = path.join(rulesDir, 'style.test.yaml');
  fs.writeFileSync(
    testYamlFile,
    [
      'cases:',
      '  - name: bad_message_fails',
      '    files:',
      '      acme/v1/x.proto: |',
      '        syntax = "proto3";',
      '        package acme.v1;',
      '        message bad_name {}',
      '    want:',
      '      - rule: MSG_PASCAL',
      '        path: acme/v1/x.proto',
      '        line: 3',
      '        message: message names must be PascalCase',
      '',
    ].join('\n'),
  );

  const moneyProtoPath = path.join(wsDir, 'acme', 'v1', 'money.proto');
  fs.writeFileSync(
    moneyProtoPath,
    [
      'syntax = "proto3";',
      'package acme.v1;',
      '',
      'message Money {',
      '  string currency_code = 1;',
      '}',
      '',
    ].join('\n'),
  );

  const protoPath = path.join(wsDir, 'acme', 'v1', 'order.proto');
  const protoContent = [
    'syntax = "proto3";',
    'package acme.v1;',
    'import "google/protobuf/timestamp.proto";',
    'message Order {',
    '  google.protobuf.Timestamp created_at = 1;',
    '  Order parent = 2;',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(protoPath, protoContent);

  const args = buildLspArgs([], '', wsDir);
  const proc = spawn(pbBin, args, {
    cwd: wsDir,
    env: { ...process.env, PBCACHE: cacheDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = new StdioJsonRpcClient(proc);

  try {
    const wsUri = pathToFileURL(wsDir).toString();
    const initRes = await rpc.request('initialize', {
      processId: process.pid,
      rootUri: wsUri,
      workspaceFolders: [{ uri: wsUri, name: 'workspace' }],
      capabilities: {
        general: { positionEncodings: ['utf-16'] },
        workspace: { didChangeWatchedFiles: { dynamicRegistration: true } },
        textDocument: {
          codeAction: {
            codeActionLiteralSupport: {
              codeActionKind: { valueSet: ['quickfix', 'refactor.rewrite', 'source.organizeImports'] },
            },
          },
        },
      },
    });

    assert.deepEqual(initRes.capabilities.executeCommandProvider.commands, [
      'pb.test',
      'pb.test.rule',
      'pb.dep.tidy',
      'pb.dep.download',
    ]);
    assert.deepEqual(
      filterServerExecuteCommands(initRes.capabilities.executeCommandProvider.commands),
      ['pb.test', 'pb.test.rule'],
    );
    assert.equal(initRes.capabilities.documentHighlightProvider, true);
    assert.equal(initRes.capabilities.selectionRangeProvider, true);
    assert.ok(initRes.capabilities.completionProvider.triggerCharacters.includes('['));
    assert.ok(initRes.capabilities.completionProvider.triggerCharacters.includes('{'));
    rpc.notify('initialized', {});

    const pbYamlUri = pathToFileURL(pbYamlPath).toString();
    await rpc.waitForDiagnostics((map) => (map.get(pbYamlUri) ?? []).some((d) => d.code === 'unpinned'));

    // 1. Verify unpinned CodeAction emits pb.dep.tidy & pb.dep.download with projectRoot arg.
    const unpinnedDiag = rpc.diagnosticsByUri.get(pbYamlUri).find((d) => d.code === 'unpinned');
    const actions = await rpc.request('textDocument/codeAction', {
      textDocument: { uri: pbYamlUri },
      range: unpinnedDiag.range,
      context: { diagnostics: [unpinnedDiag] },
    });
    const cmdNames = actions.map((a) => a.command?.command).filter(Boolean);
    assert.ok(cmdNames.includes('pb.dep.tidy'));
    assert.ok(cmdNames.includes('pb.dep.download'));
    const tidyAction = actions.find((a) => a.command?.command === 'pb.dep.tidy');
    assert.equal(fs.realpathSync(tidyAction.command.arguments[0]), fs.realpathSync(wsDir));

    // 2. Remove unpinned dep in memory so compilation succeeds, then test WKT definition -> read-only cache guard.
    const cleanPbYaml = [
      'module: github.com/acme/demo',
      'lint:',
      '  rulesets:',
      '    - path: ./rules',
      '      alias: custom',
      '  enable:',
      '    - custom:MSG_PASCAL',
      '',
    ].join('\n');
    rpc.notify('textDocument/didOpen', {
      textDocument: { uri: pbYamlUri, languageId: 'pb-yaml', version: 1, text: cleanPbYaml },
    });
    const protoUri = pathToFileURL(protoPath).toString();
    rpc.notify('textDocument/didOpen', {
      textDocument: { uri: protoUri, languageId: 'proto', version: 1, text: protoContent },
    });
    await rpc.waitForDiagnostics((map) => (map.get(pbYamlUri) ?? []).length === 0);

    const defRes = await rpc.request('textDocument/definition', {
      textDocument: { uri: protoUri },
      position: { line: 4, character: 20 }, // google.protobuf.Timestamp
    });
    const defLoc = Array.isArray(defRes) ? defRes[0] : defRes;
    assert.ok(defLoc && typeof defLoc.uri === 'string');
    const wktFsPath = fileURLToPath(defLoc.uri);
    assert.equal(isCachedReadOnlyPath(wktFsPath), true);
    const st = fs.statSync(wktFsPath);
    assert.equal(st.mode & 0o222, 0, 'materialized WKT file must be read-only on disk');

    // 2b. Verify documentHighlight and selectionRange on Order.
    const highlights = await rpc.request('textDocument/documentHighlight', {
      textDocument: { uri: protoUri },
      position: { line: 3, character: 10 }, // message Order
    });
    assert.ok(Array.isArray(highlights) && highlights.length >= 2);

    const selRanges = await rpc.request('textDocument/selectionRange', {
      textDocument: { uri: protoUri },
      positions: [{ line: 4, character: 20 }],
    });
    assert.ok(Array.isArray(selRanges) && selRanges.length === 1);
    assert.ok(selRanges[0].parent, 'selectionRange must expose nested parent ranges');

    // 2c. Verify unimported symbol completion auto-import additionalTextEdits and missing-import QuickFix.
    const autoImportDraft = [
      'syntax = "proto3";',
      'package acme.v1;',
      'import "google/protobuf/timestamp.proto";',
      'message Order {',
      '  google.protobuf.Timestamp created_at = 1;',
      '  Mon',
      '}',
      '',
    ].join('\n');
    rpc.notify('textDocument/didChange', {
      textDocument: { uri: protoUri, version: 2 },
      contentChanges: [{ text: autoImportDraft }],
    });
    const compRes = await rpc.request('textDocument/completion', {
      textDocument: { uri: protoUri },
      position: { line: 5, character: 5 },
    });
    const compItems = Array.isArray(compRes) ? compRes : (compRes?.items ?? []);
    const moneyItem = compItems.find((it) => it.label === 'Money');
    assert.ok(moneyItem, 'completion must offer unimported sibling message Money');
    assert.ok(
      Array.isArray(moneyItem.additionalTextEdits) &&
        moneyItem.additionalTextEdits.some((e) => e.newText.includes('import "acme/v1/money.proto";')),
      'Money completion must carry auto-import additionalTextEdits',
    );

    const missingImportProto = [
      'syntax = "proto3";',
      'package acme.v1;',
      'import "google/protobuf/timestamp.proto";',
      'message Order {',
      '  google.protobuf.Timestamp created_at = 1;',
      '  Money total = 2;',
      '}',
      '',
    ].join('\n');
    rpc.notify('textDocument/didChange', {
      textDocument: { uri: protoUri, version: 3 },
      contentChanges: [{ text: missingImportProto }],
    });
    await rpc.waitForDiagnostics(
      (map) =>
        rpc.diagnosticVersionByUri.get(protoUri) === 3 &&
        (map.get(protoUri) ?? []).some((d) => d.message.includes('Money')),
    );
    const protoDiags = rpc.diagnosticsByUri.get(protoUri);
    const moneyDiag = protoDiags.find((d) => d.message.includes('Money'));
    const importActions = await rpc.request('textDocument/codeAction', {
      textDocument: { uri: protoUri },
      range: moneyDiag.range,
      context: { diagnostics: [moneyDiag] },
    });
    assert.ok(
      importActions.some((a) => a.title === 'Import "acme/v1/money.proto"'),
      'missing-import diagnostic must offer Import "acme/v1/money.proto" QuickFix',
    );

    rpc.notify('textDocument/didChange', {
      textDocument: { uri: protoUri, version: 4 },
      contentChanges: [{ text: protoContent }],
    });
    await rpc.waitForDiagnostics(
      (map) =>
        rpc.diagnosticVersionByUri.get(protoUri) === 4 && (map.get(protoUri) ?? []).length === 0,
    );

    // 3. Verify CodeLens + Test Explorer discovery & workspace/executeCommand (pb.test & pb.test.rule).
    const rulesUri = pathToFileURL(rulesFile).toString();
    rpc.notify('textDocument/didOpen', {
      textDocument: { uri: rulesUri, languageId: 'pb-rules-yaml', version: 1, text: rulesContent },
    });
    const discovered = extractRulesFromYaml(rulesContent);
    assert.deepEqual(discovered, [{ id: 'MSG_PASCAL', line: 2 }]);

    const lenses = await rpc.request('textDocument/codeLens', {
      textDocument: { uri: rulesUri },
    });
    assert.equal(lenses.length, 2);
    assert.equal(lenses[0].command.command, 'pb.test');
    assert.equal(lenses[1].command.command, 'pb.test.rule');
    assert.deepEqual(lenses[1].command.arguments, [rulesUri, 'MSG_PASCAL']);

    const rawSuiteRes = await rpc.request('workspace/executeCommand', {
      command: 'pb.test',
      arguments: [rulesUri],
    });
    const normSuite = normalizeTestCommandResult(rawSuiteRes);
    assert.equal(normSuite.passed, 1);
    assert.equal(normSuite.failed, 0);
    assert.equal(normSuite.cases[0].passed, true);

    // Break the rule in an UNSAVED overlay (`didChange`) and confirm `pb.test.rule` catches failure without disk save!
    const brokenRulesContent = rulesContent.replace(
      "case(message.name, 'pascal') == message.name",
      "message.name != ''",
    );
    rpc.notify('textDocument/didChange', {
      textDocument: { uri: rulesUri, version: 2 },
      contentChanges: [{ text: brokenRulesContent }],
    });
    const rawBrokenRes = await rpc.request('workspace/executeCommand', {
      command: 'pb.test.rule',
      arguments: [rulesUri, 'MSG_PASCAL'],
    });
    const normBroken = normalizeTestCommandResult(rawBrokenRes);
    assert.equal(normBroken.passed, 0);
    assert.equal(normBroken.failed, 1);
    assert.equal(normBroken.cases[0].passed, false);
    assert.ok(normBroken.cases[0].failures.length > 0);

    await rpc.request('shutdown', null);
    rpc.notify('exit', null);
    const exitCode = await new Promise((resolve) => proc.on('exit', resolve));
    assert.equal(exitCode, 0);
  } finally {
    if (proc.exitCode === null) {
      proc.kill('SIGKILL');
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
