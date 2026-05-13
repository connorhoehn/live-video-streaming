// Structured CLI logger — zero external dependencies.
// Supports text and JSON output formats and configurable log levels.
// Pods log to stdout; cluster log stack handles aggregation — no file output.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const LEVEL_LABEL: Record<LogLevel, string> = {
  debug: 'DEBUG',
  info: 'INFO ',
  warn: 'WARN ',
  error: 'ERROR',
};

export interface CLILoggerOptions {
  level: LogLevel;
  format: 'text' | 'json';
  /** Output stream. Default: process.stdout */
  output: NodeJS.WritableStream;
  /** Optional secondary stream (e.g. a file write stream). */
  fileOutput?: NodeJS.WritableStream;
}

export class CLILogger {
  private level: number;
  private readonly format: 'text' | 'json';
  private readonly output: NodeJS.WritableStream;
  private readonly fileOutput?: NodeJS.WritableStream;

  constructor(options: CLILoggerOptions) {
    this.level = LEVEL_ORDER[options.level];
    this.format = options.format;
    this.output = options.output;
    this.fileOutput = options.fileOutput;
  }

  debug(msg: string, data?: Record<string, unknown>): void {
    this.write('debug', msg, data);
  }

  info(msg: string, data?: Record<string, unknown>): void {
    this.write('info', msg, data);
  }

  warn(msg: string, data?: Record<string, unknown>): void {
    this.write('warn', msg, data);
  }

  error(msg: string, data?: Record<string, unknown>): void {
    this.write('error', msg, data);
  }

  /** Update the minimum log level at runtime (e.g. on SIGHUP). */
  setLevel(level: LogLevel): void {
    this.level = LEVEL_ORDER[level];
  }

  private write(level: LogLevel, msg: string, data?: Record<string, unknown>): void {
    if (LEVEL_ORDER[level] < this.level) return;

    const line = this.format === 'json'
      ? this.formatJson(level, msg, data)
      : this.formatText(level, msg, data);

    this.output.write(line + '\n');
    this.fileOutput?.write(line + '\n');
  }

  private formatText(level: LogLevel, msg: string, data?: Record<string, unknown>): string {
    const ts = new Date().toISOString();
    let line = `${ts} ${LEVEL_LABEL[level]} [dcore] ${msg}`;  // human-readable (local dev)
    if (data && Object.keys(data).length > 0) {
      line += ' ' + JSON.stringify(data);
    }
    return line;
  }

  private formatJson(level: LogLevel, msg: string, data?: Record<string, unknown>): string {
    const entry: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      component: 'dcore',
      msg,
    };
    if (data) {
      Object.assign(entry, data);
    }
    return JSON.stringify(entry);
  }
}

export function createCLILogger(options: {
  format?: 'text' | 'json';
  level?: LogLevel;
}): CLILogger {
  return new CLILogger({
    level: options.level ?? 'info',
    format: options.format ?? 'text',
    output: process.stdout,
  });
}
