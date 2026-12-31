import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const manifests = [
  ...['core', 'claude-code', 'hermes', 'codex'].map(p => `packages/${p}/package.json`),
  'packages/claude-code/.claude-plugin/plugin.json',
  'packages/codex/.codex-plugin/plugin.json',
];

for (const mode of ['stable', 'nightly', 'promote']) {
  test(`${mode} release pins local MCP and preserves external dependencies`, () => {
    const temp = mkdtempSync(join(tmpdir(), 'ours-bump-test-'));
    try {
      const bin = join(temp, 'bin');
      const home = join(temp, 'home');
      mkdirSync(bin); mkdirSync(home);
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !key.startsWith('OURS_') && !key.startsWith('GIT_') && !key.startsWith('GITHUB_')
        && !key.toLowerCase().startsWith('npm_config_')));
      Object.assign(env, { HOME: home, PATH: `${bin}:${env.PATH}`, GIT_CONFIG_NOSYSTEM: '1',
        OURS_BUMP_DRY_RUN: '1', OURS_RELEASE_MODE: mode });
      // No network or lifecycle scripts: only the exact npm operations the bump needs.
      writeFileSync(join(bin, 'npm'), `#!/bin/sh
case "$1:$3" in
  view:version) echo 0.0.0 ;;
  view:versions) echo '[]' ;;
  install:--ignore-scripts) test "$2" = --package-lock-only ;;
  *) echo "unexpected npm invocation" >&2; exit 90 ;;
esac
`, { mode: 0o755 });
      const before = new Map();
      for (const file of manifests) {
        mkdirSync(dirname(join(temp, file)), { recursive: true });
        cpSync(join(root, file), join(temp, file));
        before.set(file, JSON.parse(readFileSync(join(temp, file))));
      }
      cpSync(join(root, '.github/workflows/scripts/bump-versions.sh'), join(temp, 'bump.sh'));
      writeFileSync(join(temp, 'package-lock.json'), '{"fixture":true}\n');
      function run(command, args) {
        const r = spawnSync(command, args, { cwd: temp, env, encoding: 'utf8', timeout: 30_000 });
        assert.equal(r.status, 0, `${command}: ${r.error ?? ''}\n${r.stdout}\n${r.stderr}`);
        return r.stdout.trim();
      }
      run('git', ['init', '-q']);
      run('git', ['add', '.']);
      run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fix: release fixture']);
      const head = run('git', ['rev-parse', 'HEAD']);
      run('bash', ['bump.sh']);
      const versions = new Set();
      for (const file of manifests) {
        const after = JSON.parse(readFileSync(join(temp, file)));
        versions.add(after.version);
        assert.notEqual(after.version, before.get(file).version);
        const expected = before.get(file).dependencies && { ...before.get(file).dependencies };
        if (expected?.['@ours.network/mcp']) expected['@ours.network/mcp'] = after.version;
        assert.deepEqual(after.dependencies, expected, `${file}: dependency graph changed`);
      }
      assert.equal(versions.size, 1);
      assert.equal([...versions][0].includes('-nightly.'), mode === 'nightly');
      if (mode === 'stable') assert.match([...versions][0], /^\d+\.\d+\.\d+$/);
      assert.equal(run('git', ['rev-parse', 'HEAD']), head, 'dry-run must not commit');
      assert.equal(readFileSync(join(temp, 'package-lock.json'), 'utf8'), '{"fixture":true}\n');
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
}

// D2 breaking version line: NIGHTLY_BASE_MAJOR starts the nightly on a new major
// (3.0.0-nightly.N) instead of the next minor of the published line.
function runNightly({ latest, versions, baseMajor }) {
  const temp = mkdtempSync(join(tmpdir(), 'ours-bump-major-'));
  try {
    const bin = join(temp, 'bin');
    const home = join(temp, 'home');
    mkdirSync(bin); mkdirSync(home);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !key.startsWith('OURS_') && !key.startsWith('GIT_') && !key.startsWith('GITHUB_')
      && key !== 'NIGHTLY_BASE_MAJOR' && !key.toLowerCase().startsWith('npm_config_')));
    Object.assign(env, { HOME: home, PATH: `${bin}:${env.PATH}`, GIT_CONFIG_NOSYSTEM: '1',
      OURS_BUMP_DRY_RUN: '1', OURS_RELEASE_MODE: 'nightly' });
    if (baseMajor !== undefined) env.NIGHTLY_BASE_MAJOR = baseMajor;
    writeFileSync(join(bin, 'npm'), `#!/bin/sh
case "$1:$3" in
  view:version) echo ${latest} ;;
  view:versions) echo '${JSON.stringify(versions)}' ;;
  *) echo "unexpected npm invocation" >&2; exit 90 ;;
esac
`, { mode: 0o755 });
    for (const file of manifests) {
      mkdirSync(dirname(join(temp, file)), { recursive: true });
      const json = JSON.parse(readFileSync(join(root, file)));
      json.version = '2.0.10';
      if (json.dependencies?.['@ours.network/mcp']) json.dependencies['@ours.network/mcp'] = '2.0.10';
      writeFileSync(join(temp, file), JSON.stringify(json, null, 2) + '\n');
    }
    cpSync(join(root, '.github/workflows/scripts/bump-versions.sh'), join(temp, 'bump.sh'));
    writeFileSync(join(temp, 'package-lock.json'), '{"fixture":true}\n');
    const git = (args) => spawnSync('git', args, { cwd: temp, env, encoding: 'utf8' });
    git(['init', '-q']); git(['add', '.']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fix: fixture']);
    const r = spawnSync('bash', ['bump.sh'], { cwd: temp, env, encoding: 'utf8', timeout: 30_000 });
    return { status: r.status, output: `${r.stdout}\n${r.stderr}`,
      versions: new Set(manifests.map(f => JSON.parse(readFileSync(join(temp, f))).version)) };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

test('nightly without NIGHTLY_BASE_MAJOR keeps the next-minor line', () => {
  const r = runNightly({ latest: '2.0.10', versions: ['2.0.10'] });
  assert.equal(r.status, 0, r.output);
  assert.deepEqual([...r.versions], ['2.1.0-nightly.1']);
});

test('nightly with NIGHTLY_BASE_MAJOR=3 over latest 2.0.10 gives 3.0.0-nightly.1', () => {
  const r = runNightly({ latest: '2.0.10', versions: ['2.0.10', '2.1.0-nightly.7'], baseMajor: '3' });
  assert.equal(r.status, 0, r.output);
  assert.deepEqual([...r.versions], ['3.0.0-nightly.1']);
});

test('nightly with NIGHTLY_BASE_MAJOR=3 continues the existing 3.0.0-nightly index', () => {
  const r = runNightly({ latest: '2.0.10', versions: ['2.0.10', '3.0.0-nightly.4'], baseMajor: '3' });
  assert.equal(r.status, 0, r.output);
  assert.deepEqual([...r.versions], ['3.0.0-nightly.5']);
});

test('nightly rejects a non-numeric NIGHTLY_BASE_MAJOR', () => {
  const r = runNightly({ latest: '2.0.10', versions: [], baseMajor: 'three' });
  assert.notEqual(r.status, 0);
  assert.match(r.output, /NIGHTLY_BASE_MAJOR/);
});
