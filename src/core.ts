import * as fs from 'node:fs';
import * as path from 'node:path';

export interface ExtensionConfig {
  readonly pbPath: string;
  readonly includePaths: readonly string[];
  readonly configPath: string;
  readonly breakingBaseline: string;
}

export interface DiscoveredRule {
  readonly id: string;
  readonly line: number; // 0-based line index
}

export interface NormalizedTestCase {
  readonly suiteFile: string;
  readonly caseName: string;
  readonly passed: boolean;
  readonly failures: readonly string[];
}

export interface NormalizedTestResult {
  readonly passed: number;
  readonly failed: number;
  readonly cases: readonly NormalizedTestCase[];
}

export interface ParsedCheckDiagnostic {
  readonly filePath: string;
  readonly line: number; // 0-based
  readonly column: number; // 0-based
  readonly severity: 'error' | 'warning';
  readonly rule: string;
  readonly message: string;
  readonly isBase: boolean;
}

/**
 * Normalizes a filesystem path into a canonical comparison key, folding Windows
 * drive-letter and path casing (`C:\...` vs `c:\...`) when comparing paths.
 */
export function normalizeFsPathKey(rawPath: string): string {
  if (/^[A-Za-z]:[\\/]/.test(rawPath)) {
    const winNormalized = path.win32.normalize(rawPath).replace(/\\/g, '/').replace(/\/+$/, '');
    return winNormalized.toLowerCase();
  }
  const resolved = path.resolve(rawPath);
  if (process.platform === 'win32') {
    return resolved.replace(/\\/g, '/').toLowerCase();
  }
  return resolved;
}

function isWindowsAbsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p);
}

/**
 * Expands `${workspaceFolder}` tokens when a workspace root directory is known.
 */
export function expandWorkspaceVar(raw: string, workspaceRoot?: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !workspaceRoot) {
    return trimmed;
  }
  return trimmed.replace(/\$\{workspaceFolder\}/g, workspaceRoot);
}

/**
 * Builds the `pb lsp` CLI argument vector (`lsp [-I <dir>...] [--config <file>]`).
 */
export function buildLspArgs(
  includePaths: readonly string[],
  configPath: string,
  workspaceRoot?: string,
): string[] {
  const args: string[] = ['lsp'];
  appendCliContextArgs(args, includePaths, configPath, workspaceRoot);
  return args;
}

/**
 * Appends repeatable `-I <dir>` and `--config <file>` flags expanded against `workspaceRoot`.
 */
export function appendCliContextArgs(
  args: string[],
  includePaths: readonly string[],
  configPath: string,
  workspaceRoot?: string,
): void {
  for (const rawInc of includePaths) {
    const expanded = expandWorkspaceVar(rawInc, workspaceRoot);
    if (expanded.length > 0) {
      args.push('-I', expanded);
    }
  }
  const expandedCfg = expandWorkspaceVar(configPath, workspaceRoot);
  if (expandedCfg.length > 0) {
    args.push('--config', expandedCfg);
  }
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function stripUnquotedYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'" && line[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function splitFlowYamlList(inner: string): string[] {
  const items: string[] = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inSingle) {
      cur += ch;
      if (ch === "'" && inner[i + 1] === "'") {
        cur += "'";
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === '\\' && i + 1 < inner.length) {
        cur += inner[i + 1];
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      cur += ch;
    } else if (ch === '"') {
      inDouble = true;
      cur += ch;
    } else if (ch === ',') {
      const val = unquoteYamlScalar(cur);
      if (val.length > 0) {
        items.push(val);
      }
      cur = '';
    } else {
      cur += ch;
    }
  }
  const tail = unquoteYamlScalar(cur);
  if (tail.length > 0) {
    items.push(tail);
  }
  return items;
}

/**
 * Parses top-level `use:` directory entries from `pb.work` text (supporting block sequences,
 * single-line flow sequences with comments, and multi-line `[...]` flow sequences).
 */
export function parseWorkUseDirs(workText: string): string[] {
  const dirs: string[] = [];
  let inUse = false;
  let inFlow = false;
  let flowBuf = '';

  for (const rawLine of workText.split(/\r?\n/)) {
    const clean = stripUnquotedYamlComment(rawLine);
    if (!clean.trim()) {
      continue;
    }

    if (inFlow) {
      const closeIdx = clean.indexOf(']');
      if (closeIdx >= 0) {
        flowBuf += ' ' + clean.slice(0, closeIdx);
        dirs.push(...splitFlowYamlList(flowBuf));
        inFlow = false;
        inUse = false;
        flowBuf = '';
      } else {
        flowBuf += ' ' + clean;
      }
      continue;
    }

    const topMatch = clean.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:(.*)$/);
    if (topMatch) {
      inUse = topMatch[1] === 'use';
      const rhs = topMatch[2].trim();
      if (inUse && rhs.startsWith('[')) {
        const closeIdx = rhs.indexOf(']');
        if (closeIdx >= 0) {
          dirs.push(...splitFlowYamlList(rhs.slice(1, closeIdx)));
          inUse = false;
        } else {
          inFlow = true;
          flowBuf = rhs.slice(1);
        }
      }
      continue;
    }
    if (!inUse) {
      continue;
    }
    const itemMatch = clean.match(/^\s*-\s*(.+)$/);
    if (itemMatch) {
      const val = unquoteYamlScalar(itemMatch[1]);
      if (val.length > 0) {
        dirs.push(val);
      }
    }
  }
  return dirs;
}

/**
 * Parses top-level `root:` subdirectory from `pb.yaml` text (defaulting to `.`).
 */
export function parseManifestRootSubdir(manifestText: string): string {
  for (const line of manifestText.split(/\r?\n/)) {
    const m = line.match(/^root\s*:\s*(?:"([^"]+)"|'([^']+)'|([^\s#'"]+))\s*(?:#.*)?$/);
    if (m) {
      const val = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (val.length > 0) {
        return val;
      }
    }
  }
  return '.';
}

function isSameOrSubpath(parentDir: string, childDir: string): boolean {
  const rel = path.relative(parentDir, childDir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Walks upward from `startPath` to locate the governing `pb.work` workspace root
 * or nearest `pb.yaml` project root, enforcing `REQ-cfg-discovery` membership rules:
 * - An enclosing `pb.work` governs `startPath` only when `startPath` is the workspace
 *   root itself or lies inside a declared `use` member without an unlisted nested `pb.yaml`
 *   in between, and if `pb.work` coexists with `pb.yaml` in the same directory, `.` must
 *   appear in `use`. Otherwise returns `undefined` so CLI invocations run in the caller's
 *   directory and surface `pb`'s canonical discovery error.
 */
export function discoverProjectRoot(startPath: string): string | undefined {
  let startDir = path.resolve(startPath);
  try {
    const st = fs.statSync(startDir);
    if (!st.isDirectory()) {
      startDir = path.dirname(startDir);
    }
  } catch {
    startDir = path.dirname(startDir);
  }

  const manifestDirs: string[] = [];
  let workDir: string | undefined;
  let current = startDir;
  for (;;) {
    if (fs.existsSync(path.join(current, 'pb.yaml'))) {
      manifestDirs.push(current);
    }
    if (fs.existsSync(path.join(current, 'pb.work'))) {
      workDir = current;
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  if (workDir === undefined) {
    return manifestDirs[0];
  }

  let useDirs: string[];
  try {
    useDirs = parseWorkUseDirs(fs.readFileSync(path.join(workDir, 'pb.work'), 'utf8'));
  } catch {
    return undefined;
  }
  if (useDirs.length === 0) {
    return undefined;
  }

  const rootHasManifest = fs.existsSync(path.join(workDir, 'pb.yaml'));
  const normalizedMembers = useDirs.map((u) => path.resolve(workDir, u));
  const dotInUse = normalizedMembers.some((m) => m === workDir);
  if (rootHasManifest && !dotInUse) {
    return undefined;
  }

  if (startDir === workDir) {
    return workDir;
  }

  let deepestMember: string | undefined;
  for (const memDir of normalizedMembers) {
    if (isSameOrSubpath(memDir, startDir)) {
      if (deepestMember === undefined || memDir.length > deepestMember.length) {
        deepestMember = memDir;
      }
    }
  }
  if (deepestMember === undefined) {
    return undefined;
  }

  // Reject if a nested `pb.yaml` sits strictly beneath `deepestMember` and above/at `startDir` without being in `use`.
  const nearestManifest = manifestDirs[0];
  if (
    nearestManifest !== undefined &&
    isSameOrSubpath(deepestMember, nearestManifest) &&
    nearestManifest !== deepestMember
  ) {
    return undefined;
  }

  return workDir;
}

/**
 * Collects all `pb.work` and `pb.yaml` files governed by `targetRoot` (including workspace
 * `use` members and an explicit `--config` path when set).
 */
export function collectGovernedManifestPaths(
  targetRoot: string,
  explicitConfigPath?: string,
): string[] {
  const root = path.resolve(targetRoot);
  const out = new Set<string>([
    path.join(root, 'pb.work'),
    path.join(root, 'pb.yaml'),
  ]);
  const workPath = path.join(root, 'pb.work');
  if (fs.existsSync(workPath)) {
    try {
      const useDirs = parseWorkUseDirs(fs.readFileSync(workPath, 'utf8'));
      for (const u of useDirs) {
        out.add(path.resolve(root, u, 'pb.yaml'));
      }
    } catch {
      // Ignore unreadable pb.work while collecting candidate paths.
    }
  }
  if (explicitConfigPath && explicitConfigPath.trim().length > 0) {
    out.add(path.resolve(root, explicitConfigPath.trim()));
  }
  return [...out];
}

/**
 * Collects ordered `.proto` include root directories for `targetRoot` so import-relative
 * CLI diagnostic paths (`acme/v1/item.proto`) resolve to their real host paths across
 * `root: proto` modules, `pb.work` workspace members, and `-I` include directories.
 */
export function collectIncludeRootsForProject(
  targetRoot: string,
  extraIncludeDirs: readonly string[] = [],
  explicitConfigPath?: string,
): string[] {
  const root = path.resolve(targetRoot);
  const roots: string[] = [];
  const addUnique = (dir: string): void => {
    const resolved = path.resolve(dir);
    if (!roots.includes(resolved)) {
      roots.push(resolved);
    }
  };

  const addModuleDir = (modDir: string, manifestFile?: string): void => {
    const mf = manifestFile ?? path.join(modDir, 'pb.yaml');
    let sub = '.';
    if (fs.existsSync(mf)) {
      try {
        sub = parseManifestRootSubdir(fs.readFileSync(mf, 'utf8'));
      } catch {
        sub = '.';
      }
    }
    addUnique(path.resolve(modDir, sub));
  };

  if (explicitConfigPath && explicitConfigPath.trim().length > 0) {
    const cfgAbs = path.resolve(root, explicitConfigPath.trim());
    addModuleDir(path.dirname(cfgAbs), cfgAbs);
  }

  const workPath = path.join(root, 'pb.work');
  if (fs.existsSync(workPath)) {
    try {
      const useDirs = parseWorkUseDirs(fs.readFileSync(workPath, 'utf8'));
      for (const u of useDirs) {
        addModuleDir(path.resolve(root, u));
      }
    } catch {
      // Fall through to root.
    }
  } else if (fs.existsSync(path.join(root, 'pb.yaml'))) {
    addModuleDir(root);
  }

  for (const inc of extraIncludeDirs) {
    if (inc.trim().length > 0) {
      addUnique(path.resolve(root, inc.trim()));
    }
  }
  addUnique(root);
  return roots;
}

/**
 * Reports whether `fsPath` is a rule file or rule test fixture (`*.rules.yaml`, `*_test.proto`, `*.test.yaml`).
 */
export function isRuleSuiteFile(fsPath: string): boolean {
  return (
    fsPath.endsWith('.rules.yaml') ||
    fsPath.endsWith('_test.proto') ||
    fsPath.endsWith('.test.yaml')
  );
}

/**
 * Extracts `rules[*].id` entries and their 0-based line numbers from a `*.rules.yaml` document,
 * tracking each `rules:` sequence item's mapping indentation so nested `id:` keys (such as
 * inside `params[*].default`), other top-level sections, block scalars, and comments are ignored.
 */
export function extractRulesFromYaml(rawText: string): DiscoveredRule[] {
  const lines = rawText.split(/\r?\n/);
  const rules: DiscoveredRule[] = [];
  let inRulesSection = false;
  let inBlockScalar = false;
  let blockIndent = 0;
  let ruleDashIndent: number | undefined;
  let currentRuleKeyIndent: number | undefined;
  let currentRuleHasId = false;

  const parseIdValue = (rhs: string): string => {
    const m = rhs.match(/^\s*(?:"([^"]+)"|'([^']+)'|([^\s#'"]+))\s*(?:#.*)?$/);
    return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inBlockScalar) {
      if (/^\s*$/.test(line)) {
        continue;
      }
      const leading = line.match(/^(\s*)/)?.[1].length ?? 0;
      if (leading > blockIndent) {
        continue;
      }
      inBlockScalar = false;
    }

    if (/^\s*(?:#.*)?$/.test(line)) {
      continue;
    }

    const topKeyMatch = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:/);
    if (topKeyMatch) {
      inRulesSection = topKeyMatch[1] === 'rules';
      ruleDashIndent = undefined;
      currentRuleKeyIndent = undefined;
      currentRuleHasId = false;
      continue;
    }

    if (!inRulesSection) {
      continue;
    }

    const blockMatch = line.match(
      /^(\s*(?:-\s+)?)[A-Za-z_][A-Za-z0-9_-]*\s*:\s*[|>][+-]?[0-9]*\s*(?:#.*)?$/,
    );
    if (blockMatch) {
      inBlockScalar = true;
      blockIndent = blockMatch[1].length;
    }

    const dashMatch = line.match(/^(\s*)-(?:\s+(.*))?$/);
    if (dashMatch) {
      const dashCol = dashMatch[1].length;
      if (ruleDashIndent === undefined || dashCol < ruleDashIndent) {
        ruleDashIndent = dashCol;
      }
      if (dashCol === ruleDashIndent) {
        const rawRest = dashMatch[2] ?? '';
        const cleanRest = stripUnquotedYamlComment(rawRest).trim();
        currentRuleHasId = false;
        if (cleanRest.length === 0) {
          currentRuleKeyIndent = undefined;
          continue;
        }
        const leadingSpacesInAfter = line.indexOf(rawRest.trimStart(), dashCol + 1);
        currentRuleKeyIndent = leadingSpacesInAfter >= 0 ? leadingSpacesInAfter : dashCol + 2;
        const inlineKey = cleanRest.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:(.*)$/);
        if (inlineKey && inlineKey[1] === 'id') {
          const id = parseIdValue(inlineKey[2]);
          if (id.length > 0) {
            rules.push({ id, line: i });
            currentRuleHasId = true;
          }
        }
        continue;
      }
    }

    if (ruleDashIndent !== undefined && !currentRuleHasId) {
      const keyMatch = line.match(/^(\s*)([A-Za-z_][A-Za-z0-9_-]*)\s*:(.*)$/);
      if (keyMatch && keyMatch[1].length > ruleDashIndent) {
        if (currentRuleKeyIndent === undefined) {
          currentRuleKeyIndent = keyMatch[1].length;
        }
        if (keyMatch[1].length === currentRuleKeyIndent && keyMatch[2] === 'id') {
          const id = parseIdValue(keyMatch[3]);
          if (id.length > 0) {
            rules.push({ id, line: i });
            currentRuleHasId = true;
          }
        }
      }
    }
  }
  return rules;
}

/**
 * Normalizes the JSON result returned by `workspace/executeCommand` for `pb.test` and `pb.test.rule`.
 */
export function normalizeTestCommandResult(raw: unknown): NormalizedTestResult {
  if (!raw || typeof raw !== 'object') {
    return { passed: 0, failed: 0, cases: [] };
  }
  const obj = raw as Record<string, unknown>;
  const passed =
    typeof obj.passed === 'number' ? obj.passed : typeof obj.Passed === 'number' ? obj.Passed : 0;
  const failed =
    typeof obj.failed === 'number' ? obj.failed : typeof obj.Failed === 'number' ? obj.Failed : 0;
  const rawCases = Array.isArray(obj.cases)
    ? obj.cases
    : Array.isArray(obj.Cases)
      ? obj.Cases
      : [];

  const cases: NormalizedTestCase[] = [];
  for (const entry of rawCases) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const c = entry as Record<string, unknown>;
    const suiteFile = String(c.SuiteFile ?? c.suiteFile ?? '');
    const caseName = String(c.CaseName ?? c.caseName ?? '');
    const casePassed = Boolean(c.Passed ?? c.passed);
    const rawFailures = Array.isArray(c.Failures)
      ? c.Failures
      : Array.isArray(c.failures)
        ? c.failures
        : [];
    const failures = rawFailures.map((f) => String(f));
    cases.push({
      suiteFile,
      caseName,
      passed: casePassed,
      failures,
    });
  }
  return { passed, failed, cases };
}

function defaultSetTargetFile(baseDir: string): string {
  const workPath = path.resolve(baseDir, 'pb.work');
  if (fs.existsSync(workPath)) {
    return workPath;
  }
  const yamlPath = path.resolve(baseDir, 'pb.yaml');
  if (fs.existsSync(yamlPath)) {
    return yamlPath;
  }
  return path.resolve(baseDir, 'pb.yaml');
}

function resolveDiagnosticFilePath(
  rawPath: string,
  baseDir: string,
  includeRoots?: readonly string[],
): string {
  if (isWindowsAbsPath(rawPath)) {
    return path.win32.normalize(rawPath);
  }
  if (path.isAbsolute(rawPath)) {
    return path.normalize(rawPath);
  }
  const candidates = includeRoots && includeRoots.length > 0 ? includeRoots : [baseDir];
  for (const root of candidates) {
    const cand = path.resolve(root, rawPath);
    if (fs.existsSync(cand)) {
      return cand;
    }
  }
  return path.resolve(candidates[0], rawPath);
}

/**
 * Parses a single `pb check` or `pb breaking` diagnostic line:
 * - Located: `<path>[:<line>[:<col>]]: <error|warning> <RULE>: <message>[ [base]]`
 * - Unlocated (`target: set`): `<error|warning> <RULE>: <message>[ [base]]`
 */
export function parseCheckLineDiagnostic(
  rawLine: string,
  baseDir: string,
  includeRoots?: readonly string[],
): ParsedCheckDiagnostic | undefined {
  const trimmed = rawLine.trim();
  if (!trimmed) {
    return undefined;
  }

  const unlocated = trimmed.match(
    /^(error|warning)\s+([A-Za-z0-9_.:-]+):\s+(.+?)(\s+\[base\])?$/,
  );
  if (unlocated) {
    const severity = unlocated[1] === 'warning' ? 'warning' : 'error';
    const rule = unlocated[2];
    const message = unlocated[3];
    const isBase = Boolean(unlocated[4]);
    return {
      filePath: defaultSetTargetFile(baseDir),
      line: 0,
      column: 0,
      severity,
      rule,
      message: isBase ? `[baseline] ${message}` : message,
      isBase,
    };
  }

  const m = trimmed.match(
    /^(.+?)(?::([0-9]+)(?::([0-9]+))?)?:\s+(error|warning)\s+([A-Za-z0-9_.:-]+):\s+(.+?)(\s+\[base\])?$/,
  );
  if (!m) {
    return undefined;
  }
  const rawPath = m[1];
  const line1 = m[2] ? Number.parseInt(m[2], 10) : 1;
  const col1 = m[3] ? Number.parseInt(m[3], 10) : 1;
  const severity = m[4] === 'warning' ? 'warning' : 'error';
  const rule = m[5];
  const message = m[6];
  const isBase = Boolean(m[7]);
  const filePath = resolveDiagnosticFilePath(rawPath, baseDir, includeRoots);

  return {
    filePath,
    line: Math.max(0, line1 - 1),
    column: Math.max(0, col1 - 1),
    severity,
    rule,
    message: isBase ? `[baseline] ${message}` : message,
    isBase,
  };
}

/**
 * Checks whether `pb.lock` in `targetRoot` has unsaved buffer modifications in the editor,
 * folding Windows drive-letter/path case differences (`C:\` vs `c:\`).
 */
export function findDirtyLockConflict(
  targetRoot: string,
  dirtyFilePaths: readonly string[],
): string | undefined {
  const lockCandidate = isWindowsAbsPath(targetRoot)
    ? `${targetRoot.replace(/[\\/]+$/, '')}\\pb.lock`
    : path.resolve(targetRoot, 'pb.lock');
  const wantKey = normalizeFsPathKey(lockCandidate);
  for (const dirty of dirtyFilePaths) {
    if (normalizeFsPathKey(dirty) === wantKey) {
      return dirty;
    }
  }
  return undefined;
}

/**
 * Reports whether `fsPath` resides inside `pb`'s materialized read-only module cache
 * (`.../@v/<version>.<digest>.dir/...`) or materialized WKT cache (`.../wkt/<24-hex>/...`),
 * independent of the configured `PBCACHE` root directory name.
 */
export function isCachedReadOnlyPath(fsPath: string): boolean {
  const slash = fsPath.replace(/\\/g, '/');
  return /\/@v\/[^/]+\.dir\//.test(slash) || /\/wkt\/[0-9a-f]{24}\//.test(slash);
}
