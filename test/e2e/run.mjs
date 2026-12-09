import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';
import { resolvePbBinary } from '../pb-bin.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function writeFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function makeWritableRecursive(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) {
        fs.chmodSync(full, 0o700);
        makeWritableRecursive(full);
      } else if (entry.isFile()) {
        fs.chmodSync(full, 0o600);
      }
    } catch {
      // Best-effort permission relaxation before cleanup (e.g. 0444 WKT files on Windows).
    }
  }
}

function createFixtureWorkspace(root, pbBin) {
  writeFile(
    root,
    '.vscode/settings.json',
    JSON.stringify(
      {
        'pb.path': pbBin,
      },
      null,
      2,
    ) + '\n',
  );

  writeFile(
    root,
    'pb.yaml',
    `module: github.com/acme/e2e
root: proto
lint:
  rulesets:
    - path: ./rules
      alias: acme
`,
  );

  writeFile(
    root,
    'rules/style.rules.yaml',
    `celEnv: 1
rules:
  - id: MSG_PASCAL
    kind: lint
    target: message
    severity: error
    cel: 'message.name == case(message.name, "pascal")'
    message: "message name must be PascalCase"
    fix:
      replacement_cel: 'case(message.name, "pascal")'
`,
  );

  writeFile(
    root,
    'rules/style_test.proto',
    `edition = "2023";

package acme.test.v1;

message GoodName {
  string id = 1;
}

message bad_sample { // want error MSG_PASCAL
  string id = 1;
}
`,
  );

  // Intentional extra spacing (triggers pb fmt) and `bad_msg` (triggers acme:MSG_PASCAL).
  writeFile(
    root,
    'proto/acme/v1/order.proto',
    `edition = "2023";

package acme.v1;

import "google/protobuf/timestamp.proto";

message Order {
    string   order_id = 1;
  google.protobuf.Timestamp created_at = 2;
}

message bad_msg {
  string detail = 1;
}
`,
  );
}

async function main() {
  const entry = path.join(repoRoot, 'dist/extension.js');
  if (!fs.existsSync(entry)) {
    throw new Error('dist/extension.js is missing — run `npm run build` before `npm run test:e2e`.');
  }

  const pbBin = resolvePbBinary();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-pb-e2e-'));

  try {
    const workspaceDir = path.join(tmpRoot, 'workspace');
    const userDataDir = path.join(tmpRoot, 'user-data');
    const extensionsDir = path.join(tmpRoot, 'extensions');
    const pbCacheDir = path.join(tmpRoot, 'pb-cache');

    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(extensionsDir, { recursive: true });
    fs.mkdirSync(pbCacheDir, { recursive: true });
    createFixtureWorkspace(workspaceDir, pbBin);

    await runTests({
      cachePath: path.join(repoRoot, '.vscode-test'),
      extensionDevelopmentPath: repoRoot,
      extensionTestsPath: path.join(repoRoot, 'test/e2e/suite.cjs'),
      launchArgs: [
        workspaceDir,
        '--disable-extensions',
        '--disable-gpu',
        `--user-data-dir=${userDataDir}`,
        `--extensions-dir=${extensionsDir}`,
      ],
      extensionTestsEnv: {
        PB_E2E_WORKSPACE: workspaceDir,
        PBCACHE: pbCacheDir,
        PBPROXY: 'off',
      },
    });
  } finally {
    try {
      makeWritableRecursive(tmpRoot);
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (cleanupErr) {
      console.warn(
        `[e2e] Warning: failed to clean up temporary directory ${tmpRoot}: ${
          cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
        }`,
      );
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
