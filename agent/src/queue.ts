/**
 * FIFO queue sederhana. CorelDRAW COM hanya stabil bila diakses satu proses
 * dalam satu waktu, jadi semua job dijalankan berurutan.
 */
export class FifoQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private depth = 0;

  get pending(): number {
    return this.depth;
  }

  add<T>(task: () => Promise<T>): Promise<T> {
    this.depth++;
    const run = this.tail.then(
      () => task(),
      () => task(),
    );
    this.tail = run.then(
      () => {
        this.depth--;
      },
      () => {
        this.depth--;
      },
    );
    return run;
  }
}
