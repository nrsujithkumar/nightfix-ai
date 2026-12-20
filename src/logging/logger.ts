import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'DEBUG' | 'SUCCESS';

export interface LogContext {
  sessionId?: string;
  taskId?: string;
}

export interface LoggerOptions {
  logFile?: string;
  writeTerminal?: (line: string, level: LogLevel) => void;
}

export type Logger = Record<Lowercase<LogLevel>, (message: string, context?: LogContext) => void>;

interface LogEntry extends LogContext {
  timestamp: string;
  level: LogLevel;
  component: string;
  message: string;
}

// Match labeled values, including quoted strings and common Authorization schemes.
const credentialField = /(?<![\w-])((["']?)(?:api[-_]?key|(?:access[-_]?|refresh[-_]?|auth[-_]?)?token|password|passwd|(?:client[-_]?)?secret|authorization)\2\s*[:=]\s*)(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?:(?:bearer|basic)[ \t]+)?[^\s,;}\]]+)/gi;

function redact(text: string): string {
  return text.replace(credentialField, '$1[REDACTED]');
}

function toTerminalLine(text: string): string {
  return text.replace(/[\r\n]/g, (character) => (character === '\r' ? '\\r' : '\\n'));
}

function writeToConsole(line: string, level: LogLevel): void {
  if (level === 'ERROR') {
    console.error(line);
  } else if (level === 'WARN') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function createLogger(component: string, options: LoggerOptions = {}): Logger {
  const logFile = resolve(options.logFile ?? 'logs/nightfix.jsonl');
  const writeTerminal = options.writeTerminal ?? writeToConsole;
  const componentName = redact(component);
  mkdirSync(dirname(logFile), { recursive: true });

  function log(level: LogLevel, message: string, context: LogContext = {}): void {
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      component: componentName,
      message: redact(message),
    };
    if (context.sessionId !== undefined) entry.sessionId = redact(context.sessionId);
    if (context.taskId !== undefined) entry.taskId = redact(context.taskId);

    const parts = [entry.timestamp, `[${entry.level}]`, `[${entry.component}]`];
    if (entry.sessionId !== undefined) parts.push(`session=${entry.sessionId}`);
    if (entry.taskId !== undefined) parts.push(`task=${entry.taskId}`);
    parts.push(entry.message);

    appendFileSync(logFile, `${JSON.stringify(entry)}\n`, 'utf8');
    writeTerminal(toTerminalLine(parts.join(' ')), level);
  }

  return {
    info: (message, context) => log('INFO', message, context),
    warn: (message, context) => log('WARN', message, context),
    error: (message, context) => log('ERROR', message, context),
    debug: (message, context) => log('DEBUG', message, context),
    success: (message, context) => log('SUCCESS', message, context),
  };
}
