/** Сериализует мутирующие вызовы по ключам; ключи берутся атомарно, поэтому без взаимоблокировок. */
export class PathLocks {
  private readonly tails = new Map<string, Promise<void>>();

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
