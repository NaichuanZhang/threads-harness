/** What one app does under one id of its own, one after another: two at once would both be the first. */
export class InTurn {
  private readonly running = new Map<string, Promise<unknown>>();

  async run<T>(app: string, id: string, action: () => Promise<T>): Promise<T> {
    const key = `${app}/${id}`;
    const before = this.running.get(key);
    const mine = (async () => {
      await before?.catch(() => {});
      return action();
    })();
    this.running.set(key, mine);
    try {
      return await mine;
    } finally {
      if (this.running.get(key) === mine) this.running.delete(key);
    }
  }
}
