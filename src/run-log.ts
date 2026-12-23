import { closeSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

let logPath: string | undefined;
let logFile: number | undefined;
let commandCount = 0;

export function startRunLog(args: string[]): string | undefined {
  const directory = join(homedir(), '.svnmbm', 'logs');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = join(directory, `${timestamp}_${process.pid}_${randomUUID()}.log`);
  try {
    mkdirSync(directory, { recursive: true });
    logFile = openSync(path, 'wx', 0o600);
    logPath = path;
  } catch (error) {
    console.error(`无法创建运行日志: ${path}\n${String(error)}`);
    return;
  }
  logEvent('运行', `开始 PID=${process.pid} cwd=${process.cwd()} args=${JSON.stringify(args)}`);
  process.once('exit', code => {
    logEvent('运行', `结束 exitCode=${code}`);
    if (logFile !== undefined) closeSync(logFile);
  });
  process.on('uncaughtExceptionMonitor', error => logError('未捕获异常', error));
  return logPath;
}

export function logEvent(context: string, message: string): void {
  if (logFile === undefined) return;
  try {
    const prefix = `[${new Date().toISOString()}] [${context}] `;
    const lines = stripVTControlCharacters(message).split(/\r?\n/);
    writeFileSync(logFile, lines.map(line => prefix + line).join('\n') + '\n', 'utf8');
  } catch (error) {
    // A logging failure must not interrupt a partially applied SVN operation.
    console.error(`运行日志写入失败: ${logPath}\n${String(error)}`);
    try { closeSync(logFile); } catch { /* The file is no longer usable. */ }
    logFile = undefined;
  }
}

export function logError(context: string, error: unknown): void {
  logEvent(context, error instanceof Error ? error.stack ?? error.message : String(error));
}

export function logSvnCommand(args: string[]): string {
  const context = `svn #${++commandCount} ${args[0]}`;
  logEvent(context, `开始 svn ${JSON.stringify(args)}`);
  return context;
}
