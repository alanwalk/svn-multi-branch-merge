import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, resolve } from 'node:path';
import type { MergeResult } from './merger.js';
import type { StatusEntry, StatusReadOptions } from './svn.js';
import { logEvent } from './run-log.js';

type Progress = (line: string, stream?: 'stdout' | 'stderr', rawLine?: string) => void;

export interface EngineOverrides {
  exists?: (path: string) => boolean;
  update?: (path: string, onLine: Progress) => Promise<boolean>;
  merge?: (sourceUrl: string, revisions: string[], path: string, onLine: Progress) => Promise<boolean>;
  resolve?: (path: string, accept: 'theirs-full' | 'working', onLine: Progress) => Promise<boolean>;
  status?: (path: string, options?: StatusReadOptions & { targets?: string[] }) => StatusEntry[] | Promise<StatusEntry[]>;
  commit?: (path: string, message: string, onLine: Progress, targets?: string[]) => Promise<boolean>;
  merged?: (sourceUrl: string, path: string, revisions: string[]) => Promise<Set<string>>;
}

interface MergeEngine {
  engineApiVersion: number;
  withLogSink<T>(sink: (context: string, message: string) => void, run: () => T): T;
  mergeBranch(branch: string, path: string, sourceUrl: string, revisions: string[], onLine: (line: string) => void, overrides?: EngineOverrides): Promise<MergeResult>;
  checkProtected(result: MergeResult, report: (line: string) => void): Promise<boolean>;
  commitBranch(result: MergeResult, message: string, report: (line: string) => void, overrides?: EngineOverrides): Promise<void>;
  loadMergeIgnores(root: string): string[];
  isMergeIgnored(path: string, ignores: string[]): boolean;
  dirtyEntries(entries: StatusEntry[]): StatusEntry[];
  cleanWorkspace(root: string, onLine: (line: string) => void): Promise<void>;
  assertCleanupPath(root: string, path: string, allowRoot?: boolean): Promise<void>;
  svnUpdate: NonNullable<EngineOverrides['update']>;
  svnMerge: NonNullable<EngineOverrides['merge']>;
  svnResolve: NonNullable<EngineOverrides['resolve']>;
  svnCommit: NonNullable<EngineOverrides['commit']>;
}

const require = createRequire(import.meta.url);
let engine: MergeEngine | undefined;

export function getEngine(): MergeEngine {
  if (engine) return engine;
  const entry = 'dist/engine/index.js';
  const candidates: string[] = [];
  if (process.env.SVNMERGE_TOOL_DIR) {
    const explicitPath = resolve(process.env.SVNMERGE_TOOL_DIR, entry);
    if (!existsSync(explicitPath)) throw new Error(`指定的 svnmerge 引擎不存在，请先构建: ${explicitPath}`);
    candidates.push(explicitPath);
  }
  try { candidates.push(require.resolve(`svn-merge-tool/${entry}`)); } catch { /* Also look for the global CLI. */ }
  const packageRoots = [dirname(process.execPath), ...(process.env.PATH ?? '').split(delimiter).filter(Boolean)];
  if (process.env.APPDATA) packageRoots.push(join(process.env.APPDATA, 'npm'));
  if (process.env.npm_config_prefix) packageRoots.push(process.env.npm_config_prefix);
  for (const root of packageRoots) {
    candidates.push(join(root, 'node_modules', 'svn-merge-tool', entry));
    candidates.push(resolve(root, '..', 'lib', 'node_modules', 'svn-merge-tool', entry));
    candidates.push(join(root, 'lib', 'node_modules', 'svn-merge-tool', entry));
  }
  const modulePath = candidates.find(candidate => existsSync(candidate));
  if (!modulePath) throw new Error('未找到支持非交互合并的 svnmerge，请安装 svn-merge-tool 1.0.12 或更高版本');
  const loaded = require(modulePath) as MergeEngine;
  if (loaded.engineApiVersion !== 1 || typeof loaded.mergeBranch !== 'function' || typeof loaded.commitBranch !== 'function') {
    throw new Error(`svnmerge 合并接口版本不兼容: ${modulePath}`);
  }
  engine = loaded;
  logEvent('svnmerge', `使用合并引擎: ${modulePath}`);
  return engine;
}

export function withEngine<T>(run: (engine: MergeEngine) => T): T {
  const mergeEngine = getEngine();
  return mergeEngine.withLogSink(logEvent, () => run(mergeEngine));
}
