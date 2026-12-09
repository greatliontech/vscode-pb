import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CLIENT_OWNED_COMMANDS } from '../out/core.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, relPath), 'utf8'));
}

test('package.json manifest contributions, packaging scripts, and .vscodeignore', () => {
  const pkg = readJson('package.json');
  assert.equal(pkg.name, 'vscode-pb');
  assert.equal(pkg.main, './dist/extension.js');
  assert.equal(pkg.scripts['vscode:prepublish'], 'npm run build');
  assert.ok(fs.existsSync(path.join(repoRoot, 'dist/extension.js')), 'bundled dist/extension.js must exist');

  const vscodeignore = fs.readFileSync(path.join(repoRoot, '.vscodeignore'), 'utf8');
  for (const excluded of ['node_modules/**', 'src/**', 'out/**', 'test/**', '.vscode-test/**', 'package-lock.json', '.gitignore']) {
    assert.ok(vscodeignore.includes(excluded), `.vscodeignore must exclude ${excluded}`);
  }

  const langIds = pkg.contributes.languages.map((l) => l.id);
  assert.deepEqual(langIds, ['proto', 'pb-yaml', 'pb-rules-yaml']);

  const pbYamlLang = pkg.contributes.languages.find((l) => l.id === 'pb-yaml');
  assert.deepEqual(pbYamlLang.filenames, ['pb.yaml', 'pb.work', 'pb.lock']);

  const pbRulesLang = pkg.contributes.languages.find((l) => l.id === 'pb-rules-yaml');
  assert.deepEqual(pbRulesLang.filenamePatterns, ['*.rules.yaml', '*.test.yaml']);

  const commandIds = pkg.contributes.commands.map((c) => c.command);
  assert.deepEqual(commandIds, [
    'pb.restartServer',
    'pb.dep.tidy',
    'pb.dep.download',
    'pb.generate',
    'pb.check',
    'pb.breaking',
  ]);
  assert.ok(!commandIds.includes('pb.test'));
  assert.ok(!commandIds.includes('pb.test.rule'));
  assert.deepEqual([...CLIENT_OWNED_COMMANDS], commandIds);

  const props = Object.keys(pkg.contributes.configuration.properties);
  assert.deepEqual(props, ['pb.path', 'pb.includePaths', 'pb.configPath', 'pb.breakingBaseline']);
});

test('TextMate grammars and language configurations compile cleanly and cover CEL/Editions patterns', () => {
  for (const cfgFile of ['language-configuration.json', 'yaml-language-configuration.json']) {
    const cfg = readJson(cfgFile);
    assert.ok(cfg.comments);
    if (cfg.indentationRules) {
      const incRe = new RegExp(cfg.indentationRules.increaseIndentPattern);
      const decRe = new RegExp(cfg.indentationRules.decreaseIndentPattern);
      assert.ok(incRe instanceof RegExp && decRe instanceof RegExp);
      if (cfgFile === 'yaml-language-configuration.json') {
        assert.equal(incRe.test('  cel: |'), true);
        assert.equal(incRe.test('  # comment: ignored'), false);
      }
    }
  }

  for (const grammarPath of [
    'syntaxes/proto.tmLanguage.json',
    'syntaxes/pb-yaml.tmLanguage.json',
    'syntaxes/pb-rules-yaml.tmLanguage.json',
  ]) {
    const grammar = readJson(grammarPath);
    assert.ok(grammar.scopeName);
    assert.ok(Array.isArray(grammar.patterns) && grammar.patterns.length > 0);

    const visit = (node) => {
      if (!node || typeof node !== 'object') {
        return;
      }
      for (const key of ['match', 'begin', 'end', 'while']) {
        if (typeof node[key] === 'string') {
          const normalized = key === 'while' ? node[key].replace(/\\1/g, '  ') : node[key];
          assert.doesNotThrow(
            () => new RegExp(normalized),
            `Invalid regex in ${grammarPath} (${key}): ${node[key]}`,
          );
        }
      }
      for (const capGroup of ['captures', 'beginCaptures', 'endCaptures']) {
        if (node[capGroup] && typeof node[capGroup] === 'object') {
          for (const capEntry of Object.values(node[capGroup])) {
            visit(capEntry);
          }
        }
      }
      if (Array.isArray(node.patterns)) {
        for (const child of node.patterns) {
          visit(child);
        }
      }
      if (node.repository && typeof node.repository === 'object') {
        for (const repoEntry of Object.values(node.repository)) {
          visit(repoEntry);
        }
      }
    };
    visit(grammar);
  }

  const protoGrammar = readJson('syntaxes/proto.tmLanguage.json');
  const optRe = new RegExp(protoGrammar.repository.option.match);
  assert.equal(optRe.exec('option features.(pb.go).api_level = API_OPAQUE;')?.[2], 'features.(pb.go).api_level');

  const rulesGrammar = readJson('syntaxes/pb-rules-yaml.tmLanguage.json');
  assert.equal(rulesGrammar.repository['cel-block'].contentName, 'meta.embedded.block.cel');
  const inlineDoubleRe = new RegExp(rulesGrammar.repository['cel-inline-double'].match);
  const escapedSample = '    replacement_cel: "message.name != \\"Bad\\"" # trailing';
  assert.equal(inlineDoubleRe.exec(escapedSample)?.[5], 'message.name != \\"Bad\\"');
});
