import { IWriteAheadLog } from '../types';

export class WriteAheadLog implements IWriteAheadLog {
  private log: unknown[] = [];

  append(entry: unknown): void {
    this.log.push(entry);
  }

  readAll(): unknown[] {
    return [...this.log];
  }

  clear(): void {
    this.log = [];
  }
}
