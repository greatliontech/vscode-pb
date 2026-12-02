import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  buildLspArgs,
  CLIENT_OWNED_COMMANDS,
  collectGovernedManifestPaths,
  collectIncludeRootsForProject,
  discoverProjectRoot,
  evalExistingPath,
  expandWorkspaceVar,
  extractRulesFromYaml,
  filterServerExecuteCommands,
  findDirtyLockConflict,
  isCachedReadOnlyPath,
  isRuleSuiteFile,
  normalizeFsPathKey,
  normalizeTestCommandResult,
  parseCheckLineDiagnostic,
  parseWorkUseDirs,
} from '../out/core.js';

test('expandWorkspaceVar, buildLspArgs, and filterServerExecuteCommands handle workspace variables and command ownership', () => {
  assert.equal(expandWorkspaceVar('  ${workspaceFolder}/proto ', '/repo'), '/repo/proto');
  assert.equal(expandWorkspaceVar('', '/repo'), '');
  assert.deepEqual(buildLspArgs([], '', '/repo'), ['lsp']);
  assert.deepEqual(
    buildLspArgs(['${workspaceFolder}/api', '  ', '/shared/include'], '${workspaceFolder}/pb.yaml', '/repo'),
    ['lsp', '-I', '/repo/api', '-I', '/shared/include', '--config', '/repo/pb.yaml'],
  );
  assert.ok(CLIENT_OWNED_COMMANDS.has('pb.dep.tidy'));
  assert.ok(CLIENT_OWNED_COMMANDS.has('pb.dep.download'));
  assert.deepEqual(
    filterServerExecuteCommands(['pb.test', 'pb.test.rule', 'pb.dep.tidy', 'pb.dep.download']),
    ['pb.test', 'pb.test.rule'],
  );
  assert.deepEqual(filterServerExecuteCommands(['pb.dep.tidy', 'pb.future.serverCmd']), [
    'pb.future.serverCmd',
  ]);
  assert.deepEqual(filterServerExecuteCommands(undefined), []);
  assert.deepEqual(filterServerExecuteCommands([]), []);
});

test('discoverProjectRoot enforces REQ-cfg-discovery membership, symlinks, and pb.work + pb.yaml coexistence', () => {
  const tmp = evalExistingPath(fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-pb-discover-')));
  try {
    const wsDir = path.join(tmp, 'ws');
    const modDir = path.join(wsDir, 'payments', 'v1');
    const unlistedDir = path.join(wsDir, 'unlisted');
    const nestedUnlisted = path.join(modDir, 'submod');
    fs.mkdirSync(nestedUnlisted, { recursive: true });
    fs.mkdirSync(unlistedDir, { recursive: true });

    fs.writeFileSync(path.join(wsDir, 'pb.work'), 'use:\n  - payments/v1\n');
    fs.writeFileSync(path.join(modDir, 'pb.yaml'), 'module: github.com/acme/payments\nroot: proto\n');
    fs.writeFileSync(path.join(unlistedDir, 'pb.yaml'), 'module: github.com/acme/unlisted\n');
    fs.writeFileSync(path.join(nestedUnlisted, 'pb.yaml'), 'module: github.com/acme/submod\n');

    assert.equal(discoverProjectRoot(path.join(modDir, 'order.proto')), wsDir);
    assert.equal(discoverProjectRoot(wsDir), wsDir);
    // Unlisted sibling and nested unlisted module under pb.work must NOT silently resolve to wsDir.
    assert.equal(discoverProjectRoot(path.join(unlistedDir, 'a.proto')), undefined);
    assert.equal(discoverProjectRoot(path.join(nestedUnlisted, 'b.proto')), undefined);

    // Directory-named pb.yaml and symlinked pb.yaml must be rejected per REQ-cfg-discovery.
    const dirYaml = path.join(tmp, 'dir_yaml');
    fs.mkdirSync(path.join(dirYaml, 'pb.yaml'), { recursive: true });
    assert.equal(discoverProjectRoot(path.join(dirYaml, 'a.proto')), undefined);

    const symManifestDir = path.join(tmp, 'sym_manifest');
    fs.mkdirSync(symManifestDir, { recursive: true });
    const realYaml = path.join(tmp, 'real_pb.yaml');
    fs.writeFileSync(realYaml, 'module: github.com/acme/real\n');
    fs.symlinkSync(realYaml, path.join(symManifestDir, 'pb.yaml'));
    assert.equal(discoverProjectRoot(path.join(symManifestDir, 'a.proto')), undefined);

    // Symlinked workspace directory canonicalizes cleanly and matches dirty pb.lock buffers across symlink vs real path.
    const symWs = path.join(tmp, 'sym_ws');
    fs.symlinkSync(wsDir, symWs);
    assert.equal(discoverProjectRoot(path.join(symWs, 'payments', 'v1', 'order.proto')), wsDir);
    assert.equal(
      findDirtyLockConflict(wsDir, [path.join(symWs, 'pb.lock')]),
      path.join(symWs, 'pb.lock'),
    );

    // pb.work + pb.yaml in the same root requires "." in `use`.
    const invalidCoexist = path.join(tmp, 'invalid_coexist');
    fs.mkdirSync(path.join(invalidCoexist, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(invalidCoexist, 'pb.work'), 'use:\n  - sub\n');
    fs.writeFileSync(path.join(invalidCoexist, 'pb.yaml'), 'module: github.com/acme/root\n');
    assert.equal(discoverProjectRoot(invalidCoexist), undefined);

    const validCoexist = path.join(tmp, 'valid_coexist');
    fs.mkdirSync(validCoexist, { recursive: true });
    fs.writeFileSync(path.join(validCoexist, 'pb.work'), 'use: [".", sub] # inline flow with comment\n');
    fs.writeFileSync(path.join(validCoexist, 'pb.yaml'), 'module: github.com/acme/root\n');
    assert.equal(discoverProjectRoot(validCoexist), validCoexist);

    assert.deepEqual(
      parseWorkUseDirs(
        '"use": [\n  ".", # root\n  \'payments/v1\',\n  orders/v1,\n  "dir[1]",\n  \'it\'\'s/v2\',\n] # end\n',
      ),
      ['.', 'payments/v1', 'orders/v1', 'dir[1]', "it's/v2"],
    );
    assert.deepEqual(parseWorkUseDirs('{ use: ["svc/a", \'svc/b\'] }\n'), ['svc/a', 'svc/b']);

    // Governed manifests include workspace members + unsaved extraWorkTexts + explicit config.
    const governed = collectGovernedManifestPaths(wsDir, '/custom/pb.yaml', [
      'use:\n  - payments/v1\n  - orders/v2\n',
    ]);
    assert.ok(governed.includes(path.join(wsDir, 'pb.work')));
    assert.ok(governed.includes(path.join(modDir, 'pb.yaml')));
    assert.ok(governed.includes(path.join(wsDir, 'orders', 'v2', 'pb.yaml')));
    assert.ok(governed.includes('/custom/pb.yaml'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isRuleSuiteFile and extractRulesFromYaml enforce non-empty stems and ignore nested params.default id keys', () => {
  assert.equal(isRuleSuiteFile('/a/b/naming.rules.yaml'), true);
  assert.equal(isRuleSuiteFile('/a/b/naming.test.yaml'), true);
  assert.equal(isRuleSuiteFile('/a/b/naming_test.proto'), true);
  assert.equal(isRuleSuiteFile('/a/b/.rules.yaml'), false);
  assert.equal(isRuleSuiteFile('/a/b/.test.yaml'), false);
  assert.equal(isRuleSuiteFile('/a/b/_test.proto'), false);
  assert.equal(isRuleSuiteFile('/a/b/pb.yaml'), false);

  const sample = [
    'celEnv: 1',
    'functions:',
    '  - name: helper',
    '    params:',
    '      - name: id',
    '        type: string',
    '    returns: bool',
    '    cel: id != ""',
    'rules:',
    '  # comment id: IGNORED_COMMENT',
    '  - id: FIRST_RULE',
    '    kind: lint',
    '    target: message',
    '    severity: error',
    '    params:',
    '      - name: mapping_param',
    '        type: map(string, string)',
    '        default:',
    '          id: NESTED_DEFAULT_KEY_NOT_A_RULE',
    '    cel: |',
    '      // embedded block mentioning id: FAKE_IN_BLOCK',
    '      id: FAKE_IN_BLOCK',
    '      message.name != ""',
    '    message: ok',
    '  - kind: breaking',
    '    id: "SECOND_RULE"',
    '  - id: \'THIRD_RULE\' # inline comment',
    '  - # bare sequence item',
    '    id: FOURTH_BARE_DASH',
    '  - cel: |',
    '      message.name != ""',
    '    id: FIFTH_AFTER_INLINE_BLOCK',
  ].join('\n');

  assert.deepEqual(extractRulesFromYaml(sample), [
    { id: 'FIRST_RULE', line: 10 },
    { id: 'SECOND_RULE', line: 25 },
    { id: 'THIRD_RULE', line: 26 },
    { id: 'FOURTH_BARE_DASH', line: 28 },
    { id: 'FIFTH_AFTER_INLINE_BLOCK', line: 31 },
  ]);
});

test('normalizeTestCommandResult handles Go PascalCase and empty payloads', () => {
  assert.deepEqual(normalizeTestCommandResult(null), { passed: 0, failed: 0, cases: [] });

  const normalized = normalizeTestCommandResult({
    passed: 1,
    failed: 1,
    cases: [
      { SuiteFile: 'lint/naming.test.yaml', CaseName: 'ok_case', Passed: true, Failures: null },
      {
        SuiteFile: 'lint/naming.test.yaml',
        CaseName: 'bad_case',
        Passed: false,
        Failures: ['missing expected diagnostic: a.proto:1'],
      },
    ],
  });
  assert.deepEqual(normalized, {
    passed: 1,
    failed: 1,
    cases: [
      { suiteFile: 'lint/naming.test.yaml', caseName: 'ok_case', passed: true, failures: [] },
      {
        suiteFile: 'lint/naming.test.yaml',
        caseName: 'bad_case',
        passed: false,
        failures: ['missing expected diagnostic: a.proto:1'],
      },
    ],
  });
});

test('parseCheckLineDiagnostic resolves root: proto, workspace members, set-target lines, and Windows paths', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-pb-diag-'));
  try {
    const protoDir = path.join(tmp, 'services', 'orders', 'proto', 'acme', 'v1');
    fs.mkdirSync(protoDir, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'pb.work'), 'use:\n  - services/orders\n');
    fs.writeFileSync(
      path.join(tmp, 'services', 'orders', 'pb.yaml'),
      'module: github.com/acme/orders\nroot: proto\n',
    );
    const itemProto = path.join(protoDir, 'item.proto');
    fs.writeFileSync(itemProto, 'syntax = "proto3";\n');

    const includeRoots = collectIncludeRootsForProject(tmp);
    const d1 = parseCheckLineDiagnostic(
      'acme/v1/item.proto:14:3: error FIELD_NO_DELETE: a field was deleted [base]',
      tmp,
      includeRoots,
    );
    assert.deepEqual(d1, {
      filePath: itemProto,
      line: 13,
      column: 2,
      severity: 'error',
      rule: 'FIELD_NO_DELETE',
      message: '[baseline] a field was deleted',
      isBase: true,
    });

    // Unlocated `target: set` diagnostic attaches to pb.work.
    const dSet = parseCheckLineDiagnostic(
      'error RPC_REQUEST_RESPONSE_UNIQUE: every request and response is used by one rpc',
      tmp,
      includeRoots,
    );
    assert.deepEqual(dSet, {
      filePath: path.join(tmp, 'pb.work'),
      line: 0,
      column: 0,
      severity: 'error',
      rule: 'RPC_REQUEST_RESPONSE_UNIQUE',
      message: 'every request and response is used by one rpc',
      isBase: false,
    });

    // Windows drive-letter path parses cleanly without splitting on `C:`.
    const dWin = parseCheckLineDiagnostic(
      'C:\\repo\\acme\\v1\\item.proto:5:2: warning RULE_X: check warning',
      'C:\\repo',
    );
    assert.deepEqual(dWin, {
      filePath: 'C:\\repo\\acme\\v1\\item.proto',
      line: 4,
      column: 1,
      severity: 'warning',
      rule: 'RULE_X',
      message: 'check warning',
      isBase: false,
    });

    assert.equal(parseCheckLineDiagnostic('unrelated log line', tmp), undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('findDirtyLockConflict folds Windows drive casing and isCachedReadOnlyPath matches real @v/*.dir and wkt/<hex> paths', () => {
  assert.equal(
    findDirtyLockConflict('/repo/proj', ['/repo/proj/pb.yaml', '/repo/proj/pb.lock']),
    '/repo/proj/pb.lock',
  );
  assert.equal(
    findDirtyLockConflict('C:\\Users\\dev\\proj', ['c:\\users\\dev\\proj\\pb.lock']),
    'c:\\users\\dev\\proj\\pb.lock',
  );
  assert.equal(normalizeFsPathKey('C:\\Repo\\Sub\\'), 'c:/repo/sub');
  assert.equal(findDirtyLockConflict('/repo/proj', ['/repo/other/pb.lock']), undefined);

  // Real materialized WKT path under arbitrary custom PBCACHE root (not ending in `/pb`).
  assert.equal(
    isCachedReadOnlyPath('/tmp/custom_pbcache/wkt/0123456789abcdef01234567/google/protobuf/timestamp.proto'),
    true,
  );
  // Real materialized external module path (`<cache>/<esc-path>/@v/<ver>.<digest>.dir/...`).
  assert.equal(
    isCachedReadOnlyPath(
      'C:\\CustomCache\\github.com\\!acme\\common\\@v\\v1.2.0.h1_abcd1234.dir\\acme\\v1\\common.proto',
    ),
    true,
  );
  assert.equal(isCachedReadOnlyPath('/home/user/work/acme/v1/a.proto'), false);
});
