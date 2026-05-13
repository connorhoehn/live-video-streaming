import { IWriteAheadLog } from '../../types';

export class InMemoryWriteAheadLog implements IWriteAheadLog {
  private log: unknown[] = [];

  append(entry: unknown): void {
    this.log.push(entry);
  }

  readAll(): unknown[] {
    return this.log.map(entry => 
      typeof entry === 'object' && entry !== null 
        ? JSON.parse(JSON.stringify(entry))
        : entry
    );
  }

  clear(): void {
    this.log = [];
  }
}
