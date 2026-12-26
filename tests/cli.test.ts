import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseArguments } from '../src/cli.js';
import type { Config } from '../src/types.js';

const config: Config = {
  branches: Object.fromEntries(['source', 'child', 'leaf', 'disabled'].map(branch => [branch, { local_path: branch, enabled: branch !== 'disabled' }])),
  tree: { source: ['child', 'disabled'], child: ['leaf'] },
};

test('verbose follows configuration unless overridden by a CLI flag', () => {
  const detailed = { ...config, verbose: true };
  assert.equal(parseArguments([], detailed).verbose, true);
  assert.equal(parseArguments(['--verbose'], config).verbose, true);
  assert.equal(parseArguments(['source', '--no-verbose'], detailed).verbose, false);
  assert.equal(parseArguments(['--verbose', 'source', '12', '-C'], { ...config, verbose: false }).verbose, true);
});

test('quick arguments default to full merge and preserve revision and option parsing', () => {
  assert.equal(parseArguments([], config).quick, false);
  assert.equal(parseArguments(['--skip-summary-confirm'], config).quick, false);
  assert.deepEqual(parseArguments(['source'], config), { source: 'source', revisions: undefined, quick: true, concurrency: 6, skipConfirmation: false, verbose: false });
  assert.deepEqual(parseArguments(['--concurrency', '2', 'source', ' 12 , 14-16 '], config).revisions, ['12', '14', '15', '16']);
  assert.equal(parseArguments(['source', '--concurrency=3'], config).concurrency, 3);
  assert.equal(parseArguments(['source', '8888'], config).skipConfirmation, false);
  for (const args of [['source', '-C'], ['-C', 'source', '8888'], ['source', '8888', '-C'], ['-C']]) {
    assert.equal(parseArguments(args, config).skipConfirmation, true);
  }
  for (const args of [['missing'], ['leaf'], ['source', ''], ['source', '3-1'], ['source', '1', '2'], ['source', '--bad'], ['--concurrency', 'source']]) {
    assert.throws(() => parseArguments(args, config), args.join(' '));
  }
});

test('help and version work without config or SVN and do not create files', () => {
  const root = mkdtempSync(join(tmpdir(), 'svnmbm-info-'));
  const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
  try {
    for (const flag of ['-h', '--help', '-v', '-V', '--version']) {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, resolve('src/main.ts'), flag], {
        cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, PATH: '' }, encoding: 'utf8', timeout: 15000,
      });
      assert.equal(result.status, 0, result.stderr);
      if (flag === '-h' || flag === '--help') {
        assert.match(result.stdout, /--concurrency/);
        assert.match(result.stdout, /~\/.svnmbm\/config.jsonc/);
        assert.match(result.stdout, /--skip-summary-confirm/);
      } else assert.equal(result.stdout.trim(), version);
    }
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('failed startup creates an independent UTF-8 run log on every invocation', () => {
  const root = mkdtempSync(join(tmpdir(), 'svnmbm-run-log-'));
  try {
    for (let i = 0; i < 2; i++) {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, resolve('src/main.ts')], {
        cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, PATH: '' }, encoding: 'utf8', timeout: 15000,
      });
      assert.equal(result.status, 1);
      assert.match(result.stdout, /运行日志:/);
      assert.match(result.stderr, /未找到配置文件/);
    }
    const directory = join(root, '.svnmbm/logs');
    const files = readdirSync(directory);
    assert.equal(files.length, 2);
    for (const file of files) {
      assert.match(file, /\.log$/);
      const log = readFileSync(join(directory, file), 'utf8');
      assert.match(log, /\[运行\] 开始/);
      assert.match(log, /\[错误\] Error: 未找到配置文件/);
      assert.match(log, /at loadConfig/);
      assert.match(log, /\[运行\] 结束 exitCode=1/);
      assert.doesNotMatch(log, /\x1b\[/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('quick CLI requires confirmation by default and auto-commits only with -C in full and explicit modes', { timeout: 120000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'svn-quick-test-'));
  const run = (command: string, args: string[], cwd = root) => {
    const result = spawnSync(command, args, { cwd, env: { ...process.env, HOME: root, USERPROFILE: root }, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, `${command}: ${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  const svn = (...args: string[]) => run('svn', ['--non-interactive', ...args]);
  try {
    const repo = join(root, 'repo');
    run('svnadmin', ['create', repo]);
    const url = pathToFileURL(repo).href;
    const seed = join(root, 'seed');
    mkdirSync(seed);
    writeFileSync(join(seed, 'file.txt'), 'initial\n');
    svn('import', seed, `${url}/source`, '-m', 'initial');
    svn('copy', `${url}/source`, `${url}/child`, '-m', 'child');
    svn('copy', `${url}/child`, `${url}/leaf`, '-m', 'leaf');
    const branches: Config['branches'] = {};
    for (const branch of ['source', 'child', 'leaf']) {
      const path = join(root, branch);
      svn('checkout', `${url}/${branch}`, path);
      branches[branch] = { local_path: path, enabled: true };
    }
    mkdirSync(join(root, '.svnmbm'));
    writeFileSync(join(root, '.svnmbm/config.jsonc'), JSON.stringify({ branches, tree: { source: ['child'], child: ['leaf'] } }));
    const logDirectory = join(root, '.svnmbm/logs');
    const seenLogs = new Set<string>();
    const readNewLog = () => {
      const files = readdirSync(logDirectory).filter(file => !seenLogs.has(file));
      assert.equal(files.length, 1);
      seenLogs.add(files[0]);
      return readFileSync(join(logDirectory, files[0]), 'utf8');
    };
    const launch = (...args: string[]) => run(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, resolve('src/main.ts'), 'source', ...args]);
    for (const [index, mode] of ['all', 'explicit'].entries()) {
      writeFileSync(join(root, 'source', 'file.txt'), `change ${index}\n`);
      svn('commit', join(root, 'source'), '-m', `change ${index} 中文`);
      const revision = run('svnlook', ['youngest', repo]).trim();
      const beforeMerge = run('svnlook', ['youngest', repo]);
      const waiting = spawnSync(process.execPath, [
        '--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href,
        resolve('src/main.ts'), 'source', ...(mode === 'all' ? [] : [revision]),
      ], { cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root }, encoding: 'utf8', timeout: 30000 });
      assert.equal(waiting.status, 1);
      assert.match(waiting.stderr, /提交需要人工确认/);
      const waitingLog = readNewLog();
      assert.match(waitingLog, /\[svnmerge #\d+ merge\] 开始 svn /);
      assert.match(waitingLog, /\[svnmerge #\d+ merge stdout\].*file\.txt/);
      assert.match(waitingLog, /\[合并\/child\]/);
      assert.match(waitingLog, /\[错误\] Error: 提交需要人工确认/);
      assert.match(waitingLog, /\[运行\] 结束 exitCode=1/);
      assert.equal(run('svnlook', ['youngest', repo]), beforeMerge, 'no server commit without -C');
      assert.equal(readFileSync(join(root, 'child/file.txt'), 'utf8'), `change ${index}\n`, 'merge remains locally for review');
      svn('revert', '-R', join(root, 'child'));
      const output = mode === 'all' ? launch('-C') : launch(revision, '-C');
      assert.match(output, /提交成功/);
      assert.doesNotMatch(output, /确认执行？|确认以上合并汇总/);
      assert.doesNotMatch(output, /Committed revision \d+\./);
      const committedLog = readNewLog();
      assert.equal(committedLog.match(/\[svn(?:merge)? #\d+ status\] 开始 svn /g)?.length, 7, 'one normal revision needs only seven status commands');
      const mergeinfoCommands = committedLog.match(/\[svn(?:merge)? #\d+ mergeinfo\] 开始 svn .*$/gm) ?? [];
      assert.equal(mergeinfoCommands.length, 2, 'check branch-root mergeinfo once before and once after update');
      assert.ok(mergeinfoCommands.every(line => !line.includes('"--depth"')));
      assert.match(committedLog, /\[确认\] 全部正常，自动提交/);
      assert.match(committedLog, /\[svnmerge #\d+ commit\] 开始 svn /);
      const committedRevision = run('svnlook', ['youngest', repo]).trim();
      assert.match(committedLog, new RegExp(`\\[svnmerge #\\d+ commit stdout\\].*\\b${committedRevision}\\b`));
      assert.match(committedLog, /\[提交\] change \d+ 中文/);
      assert.match(committedLog, /\[运行\] 结束 exitCode=0/);
      assert.equal(svn('cat', `${url}/child/file.txt`).trim(), `change ${index}`);
      assert.equal(svn('cat', `${url}/leaf/file.txt`).trim(), 'initial');
    }
    writeFileSync(join(root, 'child/svnmerge.yaml'), 'ignore: [svnmerge.yaml]\n');
    const localScanRevisions: string[] = [];
    for (const text of ['first local scan', 'second full scan']) {
      writeFileSync(join(root, 'source/file.txt'), `${text}\n`);
      svn('commit', join(root, 'source'), '-m', text);
      localScanRevisions.push(run('svnlook', ['youngest', repo]).trim());
    }
    const detailedOutput = launch(localScanRevisions.join(','), '-C', '--verbose');
    assert.match(detailedOutput, /提交成功/);
    assert.match(detailedOutput, /\[合并\/child\] svn merge -c/);
    assert.match(detailedOutput, /\[提交\/child\] .*提交成功/);
    const localScanLog = readNewLog();
    const finalMerge = localScanLog.lastIndexOf(' 开始 svn ["merge"');
    assert.ok(finalMerge >= 0);
    const finalScan = localScanLog.slice(finalMerge).match(/\[svnmerge #\d+ status\] 开始 svn .*$/m);
    assert.ok(finalScan && !finalScan[0].includes('"--depth"'));
    const statusCommands = localScanLog.match(/\[svnmerge #\d+ status\] 开始 svn .*$/gm) ?? [];
    assert.equal(statusCommands.filter(line => line.includes('"--depth","empty"')).length, 1);
    assert.equal(localScanLog.match(/\[svnmerge #\d+ merge\] 开始 svn /g)?.length, 2);
    assert.equal(svn('cat', `${url}/child/file.txt`).trim(), 'second full scan');

    const before = run('svnlook', ['youngest', repo]).trim();
    assert.match(launch(), /无需执行/);
    assert.match(readNewLog(), /无需执行/);
    assert.equal(run('svnlook', ['youngest', repo]).trim(), before);
    const launchBlocked = () => spawnSync(process.execPath, [
      '--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href,
      resolve('src/main.ts'), 'source', '-C',
    ], { cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root }, encoding: 'utf8', timeout: 30000 });
    writeFileSync(join(root, 'child', 'file.txt'), 'local change\n');
    const dirty = launchBlocked();
    assert.equal(dirty.status, 1);
    assert.match(dirty.stderr, /工作副本需要人工处理/);
    assert.match(readNewLog(), /\[检查\/child\] 存在本地修改/);
    assert.equal(run('svnlook', ['youngest', repo]).trim(), before);
    svn('commit', join(root, 'child'), '-m', 'diverge child');
    writeFileSync(join(root, 'source', 'file.txt'), 'conflicting source\n');
    svn('commit', join(root, 'source'), '-m', 'diverge source');
    const beforeConflict = run('svnlook', ['youngest', repo]).trim();
    const conflict = launchBlocked();
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /提交需要人工确认/);
    const conflictLog = readNewLog();
    assert.match(conflictLog, /\[svnmerge #\d+ resolve\] 开始 svn /);
    assert.match(conflictLog, /解决普通冲突/);
    assert.equal(run('svnlook', ['youngest', repo]).trim(), beforeConflict);

    branches.source.local_path = join(root, 'missing-source');
    writeFileSync(join(root, '.svnmbm/config.jsonc'), JSON.stringify({ branches, tree: { source: ['child'], child: ['leaf'] } }));
    const failedCommand = launchBlocked();
    assert.equal(failedCommand.status, 1);
    const failedLog = readNewLog();
    assert.match(failedLog, /\[svn #1 info\] 开始 svn /);
    assert.match(failedLog, /\[svn #1 info stderr\].*svn:/i);
    assert.match(failedLog, /\[svn #1 info\] 结束 exitCode=[1-9]/);
    assert.match(failedLog, /\[运行\] 结束 exitCode=1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
