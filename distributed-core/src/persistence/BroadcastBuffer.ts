import { IBroadcastBuffer } from '../types';

export class BroadcastBuffer implements IBroadcastBuffer {
  private buffer: unknown[] = [];

  add(message: unknown): void {
    this.buffer.push(message);
  }

  drain(): unknown[] {
    const drained = [...this.buffer];
    this.buffer = [];
    return drained;
  }

  size(): number {
    return this.buffer.length;
  }
}
