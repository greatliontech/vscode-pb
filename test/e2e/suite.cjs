'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const vscode = require('vscode');

async function waitFor(description, checkFn, timeoutMs = 20000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await checkFn();
      if (value) {
        return value;
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const suffix = lastError ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})` : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}${suffix}`);
}

function findPosition(doc, needle) {
  const idx = doc.getText().indexOf(needle);
  assert.notEqual(idx, -1, `expected ${JSON.stringify(needle)} in ${doc.uri.fsPath}`);
  return doc.positionAt(idx);
}

function hoverMarkdownText(hovers) {
  return hovers
    .flatMap((h) => (Array.isArray(h.contents) ? h.contents : [h.contents]))
    .map((c) => (typeof c === 'string' ? c : c && typeof c.value === 'string' ? c.value : ''))
    .join('\n');
}

function completionLabel(item) {
  return typeof item.label === 'string' ? item.label : item.label.label;
}

function diagCode(diag) {
  if (diag && typeof diag.code === 'object' && diag.code !== null) {
    return String(diag.code.value ?? '');
  }
  return String(diag?.code ?? '');
}

function isMsgPascalDiag(diag) {
  return diagCode(diag).includes('MSG_PASCAL') && diag.message.includes('PascalCase');
}

function formatDiags(uri) {
  return vscode.languages.getDiagnostics(uri).map((d) => `${diagCode(d)}:${d.message}`);
}

async function runTest(name, fn) {
  const started = Date.now();
  await fn();
  console.log(`✔ [e2e] ${name} (${Date.now() - started}ms)`);
}

async function run() {
  const workspaceDir = process.env.PB_E2E_WORKSPACE;
  assert.ok(workspaceDir, 'PB_E2E_WORKSPACE must be set by test/e2e/run.mjs');

  const manifestUri = vscode.Uri.file(path.join(workspaceDir, 'pb.yaml'));
  const rulesUri = vscode.Uri.file(path.join(workspaceDir, 'rules/style.rules.yaml'));
  const orderUri = vscode.Uri.file(path.join(workspaceDir, 'proto/acme/v1/order.proto'));

  await runTest('extension activates and registers all contributed commands', async () => {
    const ext = vscode.extensions.getExtension('greatliontech.vscode-pb');
    assert.ok(ext, 'greatliontech.vscode-pb extension must be loaded');
    await ext.activate();
    assert.equal(ext.isActive, true);

    const commands = new Set(await vscode.commands.getCommands(true));
    for (const cmdId of [
      'pb.restartServer',
      'pb.dep.tidy',
      'pb.dep.download',
      'pb.generate',
      'pb.check',
      'pb.breaking',
    ]) {
      assert.ok(commands.has(cmdId), `missing contributed command ${cmdId}`);
    }
  });

  let orderDoc;
  let rulesDoc;

  await runTest('file language IDs resolve to pb-yaml, pb-rules-yaml, and proto', async () => {
    const manifestDoc = await vscode.workspace.openTextDocument(manifestUri);
    assert.equal(manifestDoc.languageId, 'pb-yaml');

    rulesDoc = await vscode.workspace.openTextDocument(rulesUri);
    assert.equal(rulesDoc.languageId, 'pb-rules-yaml');

    orderDoc = await vscode.workspace.openTextDocument(orderUri);
    assert.equal(orderDoc.languageId, 'proto');
    await vscode.window.showTextDocument(orderDoc);
  });

  await runTest('pb lsp publishes live CEL lint diagnostics and updates on unsaved edits', async () => {
    let diags;
    try {
      diags = await waitFor('acme:MSG_PASCAL diagnostic on order.proto', () => {
        const list = vscode.languages.getDiagnostics(orderUri);
        const hit = list.find(isMsgPascalDiag);
        return hit ? list : null;
      });
    } catch (err) {
      throw new Error(
        `${err.message}; order=${JSON.stringify(formatDiags(orderUri))} rules=${JSON.stringify(formatDiags(rulesUri))} manifest=${JSON.stringify(formatDiags(manifestUri))}`,
      );
    }
    assert.ok(diags.length >= 1);

    // Fix `bad_msg` in memory (without saving to disk) and confirm the diagnostic clears.
    const badPos = findPosition(orderDoc, 'bad_msg');
    const badRange = new vscode.Range(badPos, badPos.translate(0, 'bad_msg'.length));
    const fixEdit = new vscode.WorkspaceEdit();
    fixEdit.replace(orderUri, badRange, 'GoodMsg');
    assert.equal(await vscode.workspace.applyEdit(fixEdit), true);

    await waitFor('MSG_PASCAL diagnostic to clear after in-memory rename', () => {
      const list = vscode.languages.getDiagnostics(orderUri);
      const stillPresent = list.some(
        (d) => diagCode(d).includes('MSG_PASCAL') || d.message.includes('PascalCase'),
      );
      return !stillPresent;
    });

    // Restore `bad_msg` in memory so CodeAction test can verify quick fixes on it.
    const goodPos = findPosition(orderDoc, 'GoodMsg');
    const goodRange = new vscode.Range(goodPos, goodPos.translate(0, 'GoodMsg'.length));
    const restoreEdit = new vscode.WorkspaceEdit();
    restoreEdit.replace(orderUri, goodRange, 'bad_msg');
    assert.equal(await vscode.workspace.applyEdit(restoreEdit), true);

    await waitFor('MSG_PASCAL diagnostic to reappear', () => {
      const list = vscode.languages.getDiagnostics(orderUri);
      return list.some(isMsgPascalDiag);
    });
  });

  await runTest('hover, semantic completion, WKT go-to-definition, CEL quick fix, and canonical formatting work via VS Code providers', async () => {
    const fieldPos = findPosition(orderDoc, 'order_id');
    const hoverText = await waitFor('pb lsp hover markdown on order_id', async () => {
      const res = await vscode.commands.executeCommand('vscode.executeHoverProvider', orderUri, fieldPos);
      if (!Array.isArray(res) || res.length === 0) {
        return null;
      }
      const text = hoverMarkdownText(res);
      return text.includes('order_id') && text.includes('Wire:') && text.includes('tag `1`') ? text : null;
    });
    assert.ok(hoverText.includes('string'), `expected string field hover, got ${JSON.stringify(hoverText)}`);

    // Require a semantic pb lsp Class completion (not VS Code's built-in word-based Text suggestion).
    const compPos = findPosition(orderDoc, 'Timestamp');
    const semanticItem = await waitFor('semantic Timestamp completion item from pb lsp', async () => {
      const res = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', orderUri, compPos);
      if (!res || !Array.isArray(res.items)) {
        return null;
      }
      return (
        res.items.find(
          (it) => completionLabel(it).includes('Timestamp') && it.kind === vscode.CompletionItemKind.Class,
        ) || null
      );
    });
    assert.equal(semanticItem.kind, vscode.CompletionItemKind.Class);

    const importPos = findPosition(orderDoc, 'google/protobuf/timestamp.proto');
    const defs = await waitFor('WKT go-to-definition on timestamp.proto import', async () => {
      const res = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', orderUri, importPos);
      return Array.isArray(res) && res.length > 0 ? res : null;
    });
    const firstTarget = defs[0].targetUri || defs[0].uri;
    assert.ok(firstTarget, 'definition provider must return a target URI');
    assert.ok(
      firstTarget.fsPath.replace(/\\/g, '/').endsWith('/google/protobuf/timestamp.proto'),
      `expected materialized WKT timestamp.proto, got ${firstTarget.fsPath}`,
    );

    const badPos = findPosition(orderDoc, 'bad_msg');
    const badRange = new vscode.Range(badPos, badPos.translate(0, 'bad_msg'.length));
    const fixAction = await waitFor('CEL Fix quick-fix CodeAction for MSG_PASCAL', async () => {
      const res = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', orderUri, badRange);
      if (!Array.isArray(res)) {
        return null;
      }
      return (
        res.find(
          (a) =>
            typeof a.title === 'string' &&
            a.title.startsWith('Fix ') &&
            a.title.includes('MSG_PASCAL'),
        ) || null
      );
    });
    const actionEdits = fixAction.edit && fixAction.edit.get(orderUri);
    assert.ok(
      Array.isArray(actionEdits) &&
        actionEdits.some(
          (e) =>
            e.newText === 'BadMsg' &&
            e.range.isEqual(badRange) &&
            orderDoc.getText(e.range) === 'bad_msg',
        ),
      `expected quick-fix edit replacing bad_msg at ${JSON.stringify(badRange)} with BadMsg, got ${JSON.stringify(actionEdits)}`,
    );

    assert.ok(
      orderDoc.getText().includes('    string   order_id = 1;'),
      'fixture order.proto should contain unformatted order_id spacing before formatting',
    );
    const edits = await waitFor('canonical pb fmt document formatting edits on order.proto', async () => {
      const res = await vscode.commands.executeCommand('vscode.executeFormatDocumentProvider', orderUri, {
        tabSize: 2,
        insertSpaces: true,
      });
      return Array.isArray(res) && res.length > 0 ? res : null;
    });
    const formatEdit = new vscode.WorkspaceEdit();
    formatEdit.set(orderUri, edits);
    assert.equal(await vscode.workspace.applyEdit(formatEdit), true);
    const formattedText = orderDoc.getText().replace(/\r\n/g, '\n');
    assert.ok(
      formattedText.includes('\n  string order_id = 1;\n') && !formattedText.includes('    string   order_id = 1;'),
      `expected formatting edits to canonicalize order_id spacing, got edits=${JSON.stringify(edits)} text=${JSON.stringify(formattedText)}`,
    );
  });

  await runTest('CodeLens runs passing and failing pb.test non-blockingly and pb.restartServer recovers cleanly', async () => {
    await vscode.window.showTextDocument(rulesDoc);
    const lenses = await waitFor('CodeLens on rules/style.rules.yaml', async () => {
      const res = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', rulesUri);
      return Array.isArray(res) && res.some((l) => l.command && l.command.command === 'pb.test') ? res : null;
    });
    const testLens = lenses.find((l) => l.command && l.command.command === 'pb.test');
    const ruleLens = lenses.find((l) => l.command && l.command.command === 'pb.test.rule');
    assert.ok(testLens && testLens.command);
    assert.ok(ruleLens && ruleLens.command, 'expected per-rule pb.test.rule CodeLens alongside pb.test');

    const testRes = await vscode.commands.executeCommand(
      testLens.command.command,
      ...(testLens.command.arguments || []),
    );
    assert.ok(testRes && typeof testRes === 'object', `expected pb.test result object, got ${JSON.stringify(testRes)}`);
    const passed = testRes.passed ?? testRes.Passed;
    const failed = testRes.failed ?? testRes.Failed;
    const cases = testRes.cases ?? testRes.Cases;
    assert.ok(typeof passed === 'number' && passed >= 1, `expected >= 1 passing case, got ${JSON.stringify(testRes)}`);
    assert.equal(failed, 0, `expected 0 failing cases, got ${JSON.stringify(testRes)}`);
    assert.ok(Array.isArray(cases) && cases.length >= 1, `expected non-empty cases, got ${JSON.stringify(testRes)}`);

    assert.ok(
      vscode.languages.getDiagnostics(orderUri).some(isMsgPascalDiag),
      `expected MSG_PASCAL diagnostic on order.proto before pb.restartServer, got ${JSON.stringify(formatDiags(orderUri))}`,
    );

    // Sample synchronously across libuv check phases alongside onDidChangeDiagnostics so fast
    // restarts (<50ms) that coalesce inside VS Code's debounced diagnostic emitter never flake,
    // while a no-op pb.restartServer still fails.
    let sawDiagnosticsCleared = false;
    let polling = true;
    let pollHandle;
    const sampleCleared = () => {
      if (vscode.languages.getDiagnostics(orderUri).length === 0) {
        sawDiagnosticsCleared = true;
        polling = false;
        return;
      }
      if (polling) {
        pollHandle = setImmediate(sampleCleared);
      }
    };
    const diagSub = vscode.languages.onDidChangeDiagnostics((ev) => {
      if (
        ev.uris.some((u) => u.toString() === orderUri.toString()) &&
        vscode.languages.getDiagnostics(orderUri).length === 0
      ) {
        sawDiagnosticsCleared = true;
        polling = false;
      }
    });
    try {
      pollHandle = setImmediate(sampleCleared);
      await vscode.commands.executeCommand('pb.restartServer');
      if (vscode.languages.getDiagnostics(orderUri).length === 0) {
        sawDiagnosticsCleared = true;
      }
      if (!sawDiagnosticsCleared) {
        await waitFor('order.proto diagnostics to clear during pb.restartServer', () => sawDiagnosticsCleared, 5000, 20);
      }
    } finally {
      polling = false;
      if (pollHandle) {
        clearImmediate(pollHandle);
      }
      diagSub.dispose();
    }

    await waitFor('MSG_PASCAL diagnostic to be re-published after pb.restartServer', () => {
      return vscode.languages.getDiagnostics(orderUri).some(isMsgPascalDiag);
    });

    const fieldPos = findPosition(orderDoc, 'order_id');
    const postRestartHover = await waitFor('pb lsp hover markdown after pb.restartServer', async () => {
      const res = await vscode.commands.executeCommand('vscode.executeHoverProvider', orderUri, fieldPos);
      if (!Array.isArray(res) || res.length === 0) {
        return null;
      }
      const text = hoverMarkdownText(res);
      return text.includes('order_id') && text.includes('Wire:') && text.includes('tag `1`') ? text : null;
    });
    assert.ok(postRestartHover.includes('string'));

    // Regression check: failing pb.test.rule CodeLens must resolve promptly without blocking on
    // the "Show Output" warning notification.
    const celExpr = 'message.name == case(message.name, "pascal")';
    const exprPos = findPosition(rulesDoc, celExpr);
    const exprRange = new vscode.Range(exprPos, exprPos.translate(0, celExpr.length));
    const breakRuleEdit = new vscode.WorkspaceEdit();
    breakRuleEdit.replace(rulesUri, exprRange, 'false');
    assert.equal(await vscode.workspace.applyEdit(breakRuleEdit), true);
    try {
      let timeoutId;
      const failRes = await Promise.race([
        vscode.commands.executeCommand(ruleLens.command.command, ...(ruleLens.command.arguments || [])),
        new Promise((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error('failing pb.test.rule CodeLens blocked instead of returning promptly')),
            5000,
          );
        }),
      ]).finally(() => {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
      });
      assert.ok(
        failRes && typeof failRes === 'object',
        `expected failing pb.test.rule result object, got ${JSON.stringify(failRes)}`,
      );
      const failCount = failRes.failed ?? failRes.Failed;
      assert.ok(
        typeof failCount === 'number' && failCount >= 1,
        `expected >= 1 failing case for broken MSG_PASCAL rule, got ${JSON.stringify(failRes)}`,
      );
    } finally {
      const falsePos = findPosition(rulesDoc, "cel: 'false'");
      const restorePos = falsePos.translate(0, "cel: '".length);
      const restoreRange = new vscode.Range(restorePos, restorePos.translate(0, 'false'.length));
      const restoreRuleEdit = new vscode.WorkspaceEdit();
      restoreRuleEdit.replace(rulesUri, restoreRange, celExpr);
      await vscode.workspace.applyEdit(restoreRuleEdit);
    }
  });
}

module.exports = { run };
