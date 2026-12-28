/** Сериализует мутирующие вызовы по ключам; ключи берутся атомарно, поэтому без взаимоблокировок. */
export class PathLocks {
  private readonly tails = new Map<string, Promise<void>>();

  /** Те же ключи root:rel, что у инструментов агента. Оба пути переноса берём сразу. */
  holdPaths<T>(root: string, paths: readonly string[], signal: AbortSignal, fn: () => Promise<T>) {
    const keys = paths.map((path) => `${root}:${path.replaceAll("\\", "/")}`);
    return this.hold(keys, async () => {
      signal.throwIfAborted();
      return fn();
    });
  }

  async hold<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const unique = [...new Set(keys)].sort();
    const previous = unique.map((k) => this.tails.get(k) ?? Promise.resolve());
    let release: () => void = () => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    for (const key of unique) this.tails.set(key, mine);
    await Promise.all(previous);
    try {
      return await fn();
    } finally {
      release();
      for (const key of unique) if (this.tails.get(key) === mine) this.tails.delete(key);
    }
  }
}
