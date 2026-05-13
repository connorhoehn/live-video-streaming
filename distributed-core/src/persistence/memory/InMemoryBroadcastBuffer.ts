import { IBroadcastBuffer } from '../../types';

export class InMemoryBroadcastBuffer implements IBroadcastBuffer {
  private buffer: unknown[] = [];

  add(message: unknown): void {
    this.buffer.push(message);
  }

  drain(): unknown[] {
    const drained = this.buffer.map(message => 
      typeof message === 'object' && message !== null 
        ? JSON.parse(JSON.stringify(message))
        : message
    );
    this.buffer = [];
    return drained;
  }

  size(): number {
    return this.buffer.length;
  }
}
