import { mapConcurrent, validateMergeTargets, DEFAULT_CONCURRENCY } from './concurrency.js';
import type { ProgressCallback } from './progress.js';
import type { StatusEntry } from './svn.js';
import { withEngine } from './engine-client.js';
import { logError } from './run-log.js';

export const dirtyEntries = (entries: StatusEntry[]) => withEngine(engine => engine.dirtyEntries(entries));
export const assertCleanupPath = (root: string, path: string, allowRoot = false) => withEngine(engine => engine.assertCleanupPath(root, path, allowRoot));
export const cleanWorkspace = (root: string, onLine: (line: string) => void) => withEngine(engine => engine.cleanWorkspace(root, onLine));

export async function cleanWorkspaces(
  targets: Array<{ branch: string; path: string }>, concurrency = DEFAULT_CONCURRENCY,
  onProgress: ProgressCallback = () => {}, run = cleanWorkspace,
): Promise<string[]> {
  validateMergeTargets(targets);
  const issues = await mapConcurrent(targets, concurrency, async (target, index) => {
    onProgress(index, '正在检查并清理工作副本');
    try {
      await run(target.path, line => onProgress(index, line));
      onProgress(index, '清理完成，等待重新检查', { status: 'success' });
      return '';
    } catch (error) {
      logError(`清理/${target.branch}`, error);
      const issue = `${target.branch}: 清理未完成: ${String(error)}`;
      onProgress(index, issue, { status: 'error' });
      return issue;
    }
  });
  return issues.filter(Boolean);
}
