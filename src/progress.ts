import { stripVTControlCharacters } from 'node:util';
import { createLogUpdate } from 'log-update';
import cliTruncate from 'cli-truncate';
import { logEvent } from './run-log.js';
export type ProgressCallback = (index: number, line: string, result?: { status: string }) => void;

export interface BranchProgress {
  branch: string;
  latest: string;
  running: boolean;
  result?: { status: string };
}

function progressMessage(phase: string, line: string, result?: { status: string }): string | undefined {
  if (result) {
    if (phase === '合并') return line.replace(/（冲突记录 0）$/, '');
    return line;
  }
  if (phase !== '合并' && phase !== '提交') return line;
  if (/^(svn:|Skipped\b|Warning:|Error:|\[错误\]|警告|错误)/i.test(line)) return line;

  if (phase === '提交') {
    if (line.endsWith(': svn commit')) return '正在提交';
    if (/^(Adding|Deleting|Sending|Replacing|Transmitting file data)\s/.test(line)) return;
    return line;
  }

  if (line.startsWith('svn update ')) return '正在更新工作副本';
  const merge = /^svn merge -c (\d+(?:,\d+)*)\s/.exec(line);
  if (merge) {
    const revisions = merge[1].split(',');
    if (revisions.length === 1) return `正在合并 r${revisions[0]}`;
    return `正在合并 ${revisions.length} 个版本（r${revisions[0]} 等）`;
  }
  // Keep the current revision visible while SVN reports paths, checks and resolutions.
  if (/^(正在检查工作副本|At revision |Updated to revision )/.test(line)) return line;
}

export function formatProgress(items: BranchProgress[], columns: number, rows: number, phase = '合并'): string {
  const completed = items.filter(item => item.result).length;
  const active = items.filter(item => item.running).length;
  const capacity = Math.max(1, rows - 3);
  // Keep active branches visible in short terminals; final summary contains all branches.
  const visible = items.length <= capacity ? items : [
    ...items.filter(item => item.running),
    ...items.filter(item => !item.running && !item.result),
    ...items.filter(item => item.result),
  ].slice(0, capacity);
  const lines = [`${phase}进度 ${completed}/${items.length} · 进行中 ${active}`];
  for (const item of visible) {
    const icon = item.result ? (['error', 'conflict'].includes(item.result.status) ? '!' : '✓') : item.running ? '›' : '·';
    lines.push(`${icon} ${item.branch}  ${item.latest}`);
  }
  if (visible.length < items.length) lines.push(`另有 ${items.length - visible.length} 个分支，结束后查看完整汇总`);
  return lines.map(line => cliTruncate(
    stripVTControlCharacters(line).replace(/[\r\n\t]/g, ' '), Math.max(1, columns - 1),
  )).join('\n');
}

export function createBranchProgress(branches: string[], phase: string, verbose = false) {
  logEvent(phase, `阶段开始，目标: ${branches.join(', ')}`);
  let items: BranchProgress[] = branches.map(branch => ({ branch, latest: '等待开始', running: false }));
  const tty = Boolean(process.stdout.isTTY);
  const render = tty && !verbose ? createLogUpdate(process.stdout) : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const draw = () => render?.(formatProgress(items, process.stdout.columns || 80, process.stdout.rows || 24, phase));
  draw();
  return {
    setPhase(nextPhase: string) {
      phase = nextPhase;
      logEvent(phase, `阶段开始，目标: ${branches.join(', ')}`);
      items = branches.map(branch => ({ branch, latest: `等待${phase}`, running: false }));
      draw();
    },
    update(index: number, line: string, result?: { status: string }) {
      logEvent(`${phase}/${branches[index]}`, result ? `${line} [状态: ${result.status}]` : line);
      if (verbose) {
        const message = stripVTControlCharacters(`[${phase}/${branches[index]}] ${line}`);
        console.log(message.replace(/[\r\n\t]/g, ' '));
        return;
      }
      const latest = progressMessage(phase, line, result);
      if (latest === undefined) return;
      items[index] = { branch: branches[index], latest, running: !result, result };
      if (!tty) return;
      // Collapse bursts of SVN file notifications into a single redraw.
      if (!timer) timer = setTimeout(() => { timer = undefined; draw(); }, 80);
    },
    finish() {
      logEvent(phase, '阶段结束');
      if (verbose) return;
      if (timer) clearTimeout(timer);
      draw();
      render?.done();
      if (!tty) console.log(formatProgress(items, 160, items.length + 3, phase));
    },
  };
}

export async function withBranchProgress<T>(
  branches: string[], phase: string, verbose: boolean, run: (update: ProgressCallback) => Promise<T>,
): Promise<T> {
  const progress = createBranchProgress(branches, phase, verbose);
  try { return await run(progress.update); }
  finally { progress.finish(); }
}
