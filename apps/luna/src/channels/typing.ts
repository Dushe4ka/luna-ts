/** One native chat action per owner, even when several project chats are running.
 * No timer or request survives the last active turn. */
export class Typing {
  private controller: AbortController | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly running = new Set<object>();
  private owner: string | undefined;

  constructor(private send: (binding: string, signal: AbortSignal) => Promise<void>) {}

  begin(owner: string, run: object) {
    if (this.owner !== owner) this.stop();
    this.owner = owner;
    this.running.add(run);
    if (this.controller) return;
    const controller = new AbortController();
    this.controller = controller;
    const pulse = async () => {
      if (controller.signal.aborted) return;
      const started = Date.now();
      try {
        await this.send(owner, controller.signal);
      } catch {
        /* Advisory only. */
      }
      if (controller.signal.aborted) return;
      this.timer = setTimeout(pulse, Math.max(1000, 4000 - (Date.now() - started)));
      this.timer.unref();
    };
    void pulse();
  }
  end(run: object) {
    if (this.running.delete(run) && !this.running.size) this.stop();
  }
  stop() {
    this.running.clear();
    this.controller?.abort();
    this.controller = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.owner = undefined;
  }
}
