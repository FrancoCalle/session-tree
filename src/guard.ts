/**
 * Conversations being started (resumed). Until the new process shows up in a refresh, a second
 * click would start a second Claude on the same transcript; the guard holds it off for a while.
 */
export class StartGuard {
  private since = new Map<string, number>();

  constructor(private readonly waitMs: number) {}

  /** True if the key may be started now, and marks it as starting. */
  begin(key: string, now = Date.now()): boolean {
    const t = this.since.get(key);
    if (t !== undefined && now - t < this.waitMs) return false;
    this.since.set(key, now);
    return true;
  }

  /** It is running (or failed to start): lift the hold. */
  end(key: string): void {
    this.since.delete(key);
  }
}
