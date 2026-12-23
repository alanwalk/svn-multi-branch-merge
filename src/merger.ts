import { loadMergeIgnores, isMergeIgnored } from './merge-ignore.js';
import { mapConcurrent, validateMergeTargets, DEFAULT_CONCURRENCY } from './concurrency.js';
import type { ProgressCallback } from './progress.js';
export { validateMergeTargets } from './concurrency.js';
import stringWidth from 'string-width';
import type { LogEntry } from './types.js';
import { svnReadStatusAsync, type StatusEntry } from './svn.js';
import { dirtyEntries } from './workspace.js';
import { withEngine, type EngineOverrides } from './engine-client.js';
import { logEvent, logError } from './run-log.js';

export interface ConflictResult {
  path: string;
  tree: boolean;
  resolution: 'unresolved' | 'theirs-full' | 'working';
  reason?: string;
}

export interface MergeResult {
  branch: string;
  path: string;
  status: 'ready' | 'unchanged' | 'conflict' | 'error' | 'committed';
  changes: StatusEntry[];
  conflicts: ConflictResult[];
  message?: string;
  revisions?: string[];
  skippedRevisions?: string[];
  commitMessage?: string;
  mergeIgnores?: string[];
  ignoredSnapshot?: Record<string, string>;
}

export interface MergeTarget { branch: string; path: string; revisions?: string[] }

export async function checkWorkspaces(
  targets: MergeTarget[], concurrency = DEFAULT_CONCURRENCY, onProgress: ProgressCallback = () => {}, readStatus = svnReadStatusAsync,
): Promise<string[]> {
  const issues = await mapConcurrent(targets, concurrency, async (target, index) => {
    onProgress(index, '读取工作副本状态');
    try {
      const ignores = loadMergeIgnores(target.path);
      const dirty = dirtyEntries(await readStatus(target.path, { includeCleanChangelists: false })).filter(entry => !isMergeIgnored(entry.path, ignores));
      onProgress(index, dirty.length ? '存在本地修改，需处理' : '检查通过', { status: dirty.length ? 'error' : 'success' });
      return dirty.length ? `${target.branch}: 工作副本不干净，请先处理\n` + dirty.map(entry => `  ${entry.text}${entry.property} ${entry.path}`).join('\n') : '';
    } catch (error) {
      logError(`检查/${target.branch}`, error);
      onProgress(index, String(error), { status: 'error' });
      return target.branch + ': ' + String(error);
    }
  });
  return issues.filter(Boolean);
}

export function readConcurrency(args: string[]): number {
  const index = args.findIndex(arg => arg === '--concurrency' || arg.startsWith('--concurrency='));
  if (index === -1) return DEFAULT_CONCURRENCY;
  const value = args[index].includes('=') ? args[index].split('=')[1] : args[index + 1];
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('--concurrency 必须是正整数');
  return count;
}

export async function mergeBranches(
  targets: MergeTarget[], sourceUrl: string, revisions: string[], concurrency: number,
  onProgress: (index: number, line: string, result?: MergeResult) => void,
  run: typeof mergeBranch = mergeBranch,
): Promise<MergeResult[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('并发数必须是正整数');
  validateMergeTargets(targets);
  return mapConcurrent(targets, concurrency, async ({ branch, path, revisions: targetRevisions }, index) => {
    onProgress(index, '正在检查工作副本');
    let result: MergeResult;
    try {
      result = targetRevisions?.length === 0
        ? { branch, path, status: 'unchanged', changes: [], conflicts: [], revisions: [], message: '没有待合并版本' }
        : await run(branch, path, sourceUrl, targetRevisions ? ['-c', targetRevisions.join(',')] : revisions, line => onProgress(index, line));
    } catch (error) {
      logError(`合并/${branch}`, error);
      result = { branch, path, status: 'error', changes: [], conflicts: [], message: String(error) };
    }
    const labels: Record<MergeResult['status'], string> = {
      ready: '合并完成，待提交', unchanged: '无变更', conflict: '仍有冲突', error: '失败', committed: '已提交',
    };
    onProgress(index, `${labels[result.status]}${result.message ? `：${result.message}` : ''}（冲突记录 ${result.conflicts.length}）`, result);
    return result;
  });
}

export async function mergeBranch(
  branch: string, path: string, sourceUrl: string, revisions: string[],
  onLine: (line: string) => void, overrides: EngineOverrides = {},
): Promise<MergeResult> {
  return withEngine(engine => engine.mergeBranch(branch, path, sourceUrl, revisions, onLine, overrides));
}

export function formatCommitMessage(source: string, entries: LogEntry[]): string {
  if (!entries.length) throw new Error('无法生成提交信息：没有版本日志');
  const sorted = [...entries].sort((a, b) => Number(a.rev) - Number(b.rev));
  return `Merged revision(s) ${sorted.map(entry => entry.rev).join(', ')} from ${source}:\n`
    + sorted.map(entry => entry.msg).join('\n........\n') + '\n........';
}

export function formatMergeSummary(source: string, revisions: string, results: MergeResult[], time = new Date().toISOString()): string {
  const labels: Record<MergeResult['status'], string> = {
    ready: '待提交', unchanged: '无变更', conflict: '冲突未解决', error: '失败', committed: '已提交',
  };
  const lines = ['合并汇总（尚未提交）', `源分支: ${source}`, `版本: ${revisions}`, `时间: ${time}`];
  const headers = ['目标分支', '状态', '变更', '新增', '修改', '删除', '替换', '属性', '冲突'];
  const rows = results.map(result => {
    const count = (text: string) => result.changes.filter(entry => entry.text === text).length;
    return [result.branch, labels[result.status], result.changes.length,
      count('A'), count('M'), count('D'), count('R'),
      result.changes.filter(entry => entry.property === 'M').length, result.conflicts.length,
    ].map(String);
  });
  const widths = headers.map((header, index) => Math.max(stringWidth(header), ...rows.map(row => stringWidth(row[index]))));
  const formatRow = (row: string[], numeric: boolean) => '  ' + row.map((cell, index) => {
    const space = ' '.repeat(widths[index] - stringWidth(cell));
    return numeric && index >= 2 ? space + cell : cell + space;
  }).join('   ');
  const separator = '  ' + widths.map(width => '─'.repeat(width)).join('   ');
  lines.push('', formatRow(headers, false), separator);
  for (const row of rows) lines.push(formatRow(row, true), '');
  lines.push(separator);
  if (results.some(result => result.revisions || result.skippedRevisions)) {
    lines.push('', '各分支本次合并 revision:');
    for (const result of results) {
      const versions = result.revisions?.map(revision => `r${revision}`).join(', ') || '无';
      const incomplete = result.revisions?.length && ['error', 'conflict'].includes(result.status);
      lines.push(`  ${result.branch}: ${versions}${incomplete ? '（未完成，需检查）' : ''}`);
    }
  }
  const details = results.filter(result => result.message || result.conflicts.length);
  if (details.length) lines.push('', '异常与冲突详情:');
  for (const result of details) {
    lines.push(`\n  ${result.branch} (${result.path})`);
    if (result.message) lines.push(`  ${result.message}`);
    for (const conflict of result.conflicts) {
      lines.push(`  ${conflict.tree ? '树' : '普通'}冲突: ${conflict.path} → ${conflict.resolution === 'unresolved' ? '未解决' : conflict.resolution}${conflict.reason ? `（${conflict.reason}）` : ''}`);
    }
  }
  lines.push(`\n统计：待提交 ${results.filter(r => r.status === 'ready').length}，无变更 ${results.filter(r => r.status === 'unchanged').length}，发生冲突 ${results.filter(r => r.conflicts.length > 0 || r.status === 'conflict').length}，失败 ${results.filter(r => r.status === 'error').length}`);
  return lines.join('\n');
}

export function requiresConfirmation(results: MergeResult[], skipConfirmation: boolean): boolean {
  return !skipConfirmation || results.some(result => result.conflicts.length > 0 || result.status === 'conflict' || result.status === 'error');
}

/** The caller displays the complete summary before entering this commit phase. */
export async function commitAfterSummary(
  results: MergeResult[], message: string, skipConfirmation: boolean,
  confirm: () => Promise<boolean>, onLine: (line: string) => void, overrides: EngineOverrides = {},
  concurrency = DEFAULT_CONCURRENCY,
  showProgress: (run: (update: ProgressCallback) => Promise<void>) => Promise<void> = run => run((_index, line) => onLine(line)),
): Promise<boolean> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('并发数必须是正整数');
  for (const result of results.filter(result => result.status === 'ready')) {
    await withEngine(engine => engine.checkProtected(result, onLine));
  }
  if (requiresConfirmation(results, skipConfirmation)) {
    logEvent('确认', '提交需要人工确认');
    const confirmed = await confirm();
    logEvent('确认', confirmed ? '确认提交' : '取消提交');
    if (!confirmed) return false;
  } else {
    logEvent('确认', '全部正常，自动提交');
  }
  await showProgress(async update => {
    await mapConcurrent(results, concurrency, async (result, index) => {
      const report = (line: string) => update(index, line);
      if (result.status !== 'ready') {
        update(index, result.message ?? (result.status === 'unchanged' ? '无变更，跳过提交' : '合并异常，跳过提交'), result);
        return;
      }
      report('正在检查提交状态');
      try {
        await withEngine(engine => engine.commitBranch(result, message, report, overrides));
      } catch (error) {
        logError(`提交/${result.branch}`, error);
        result.status = 'error';
        result.message = String(error);
        report(`${result.branch}: ${result.message}`);
      } finally {
        update(index, result.message ?? '提交结束', result);
      }
    });
  });
  return true;
}
