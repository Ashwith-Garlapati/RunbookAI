/**
 * BoundedSet - a small insertion-ordered set with a fixed capacity.
 *
 * Used by subscribers to remember recently handled event ids without growing
 * without bound in a long-running process. When capacity is exceeded the
 * oldest id is evicted (FIFO); re-adding an existing id refreshes its position.
 */
export class BoundedSet<T = string> {
  private readonly _values = new Set<T>();

  constructor(private readonly _capacity = 10_000) {
    if (!Number.isInteger(_capacity) || _capacity <= 0) {
      throw new Error(`BoundedSet capacity must be a positive integer, got ${String(_capacity)}`);
    }
  }

  get size(): number {
    return this._values.size;
  }

  has(value: T): boolean {
    return this._values.has(value);
  }

  add(value: T): void {
    if (this._values.has(value)) {
      this._values.delete(value);
      this._values.add(value);
      return;
    }

    this._values.add(value);
    if (this._values.size > this._capacity) {
      const oldest = this._values.values().next();
      if (!oldest.done) {
        this._values.delete(oldest.value);
      }
    }
  }
}
