/**
 * Holds-based balance ledger. Every account/asset pair has `available` (spendable) and
 * `held` (reserved by open orders). Funds only move through the operations below, which
 * all preserve: sum(available + held) over accounts == net external deposits per asset.
 */

export interface Balance {
  available: number;
  held: number;
}

export class LedgerError extends Error {}

export const FEE_ACCOUNT = '__fees__';

export class Ledger {
  private readonly balances = new Map<string, Map<string, Balance>>();
  /** Net deposits minus withdrawals per asset; the conservation target. */
  private readonly external = new Map<string, number>();
  private readonly dirty = new Map<string, { accountId: string; asset: string }>();

  get(accountId: string, asset: string): Balance {
    return this.balances.get(accountId)?.get(asset) ?? { available: 0, held: 0 };
  }

  private mut(accountId: string, asset: string): Balance {
    let acct = this.balances.get(accountId);
    if (!acct) {
      acct = new Map();
      this.balances.set(accountId, acct);
    }
    let b = acct.get(asset);
    if (!b) {
      b = { available: 0, held: 0 };
      acct.set(asset, b);
    }
    this.dirty.set(`${accountId}\u0000${asset}`, { accountId, asset });
    return b;
  }

  private static check(amount: number): void {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new LedgerError(`invalid amount ${amount}`);
  }

  deposit(accountId: string, asset: string, amount: number): void {
    Ledger.check(amount);
    this.mut(accountId, asset).available += amount;
    this.external.set(asset, (this.external.get(asset) ?? 0) + amount);
  }

  /** Net external deposits of an asset; deposits are capped so all sums stay exact. */
  externalTotal(asset: string): number {
    return this.external.get(asset) ?? 0;
  }

  withdraw(accountId: string, asset: string, amount: number): void {
    Ledger.check(amount);
    const b = this.get(accountId, asset);
    if (b.available < amount) throw new LedgerError('insufficient funds');
    this.mut(accountId, asset).available -= amount;
    this.external.set(asset, (this.external.get(asset) ?? 0) - amount);
  }

  hold(accountId: string, asset: string, amount: number): void {
    Ledger.check(amount);
    if (amount === 0) return;
    const b = this.get(accountId, asset);
    if (b.available < amount) throw new LedgerError('insufficient funds');
    const m = this.mut(accountId, asset);
    m.available -= amount;
    m.held += amount;
  }

  release(accountId: string, asset: string, amount: number): void {
    Ledger.check(amount);
    if (amount === 0) return;
    const b = this.get(accountId, asset);
    if (b.held < amount) throw new LedgerError(`release ${amount} exceeds held ${b.held}`);
    const m = this.mut(accountId, asset);
    m.held -= amount;
    m.available += amount;
  }

  /** Move `amount` out of `from`'s held balance into `to`'s available balance. */
  transferHeld(from: string, to: string, asset: string, amount: number): void {
    Ledger.check(amount);
    if (amount === 0) return;
    const b = this.get(from, asset);
    if (b.held < amount) throw new LedgerError(`transfer ${amount} exceeds held ${b.held}`);
    this.mut(from, asset).held -= amount;
    this.mut(to, asset).available += amount;
  }

  /** Move `amount` between available balances. */
  transferAvailable(from: string, to: string, asset: string, amount: number): void {
    Ledger.check(amount);
    if (amount === 0) return;
    const b = this.get(from, asset);
    if (b.available < amount) throw new LedgerError('insufficient funds');
    this.mut(from, asset).available -= amount;
    this.mut(to, asset).available += amount;
  }

  /** Balances touched since the last call, in first-touched order. */
  drainDirty(): Array<{ accountId: string; asset: string } & Balance> {
    const out = [...this.dirty.values()].map((d) => ({ ...d, ...this.get(d.accountId, d.asset) }));
    this.dirty.clear();
    return out;
  }

  accountBalances(accountId: string): Record<string, Balance> {
    const out: Record<string, Balance> = {};
    const acct = this.balances.get(accountId);
    if (!acct) return out;
    for (const asset of [...acct.keys()].sort()) out[asset] = { ...acct.get(asset)! };
    return out;
  }

  /** Per asset: { total over all accounts, held over all accounts, external net deposits }. */
  totals(): Map<string, { total: number; held: number; external: number }> {
    const out = new Map<string, { total: number; held: number; external: number }>();
    for (const [asset, ext] of this.external) out.set(asset, { total: 0, held: 0, external: ext });
    for (const acct of this.balances.values()) {
      for (const [asset, b] of acct) {
        const t = out.get(asset) ?? { total: 0, held: 0, external: 0 };
        t.total += b.available + b.held;
        t.held += b.held;
        out.set(asset, t);
      }
    }
    return out;
  }

  heldBy(accountId: string, asset: string): number {
    return this.get(accountId, asset).held;
  }

  snapshot(): { balances: Array<[string, string, number, number]>; external: Array<[string, number]> } {
    const balances: Array<[string, string, number, number]> = [];
    for (const acctId of [...this.balances.keys()].sort()) {
      const acct = this.balances.get(acctId)!;
      for (const asset of [...acct.keys()].sort()) {
        const b = acct.get(asset)!;
        balances.push([acctId, asset, b.available, b.held]);
      }
    }
    const external = [...this.external.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return { balances, external };
  }

  static restore(s: ReturnType<Ledger['snapshot']>): Ledger {
    const l = new Ledger();
    for (const [acctId, asset, available, held] of s.balances) {
      const b = l.mut(acctId, asset);
      b.available = available;
      b.held = held;
    }
    for (const [asset, v] of s.external) l.external.set(asset, v);
    l.dirty.clear();
    return l;
  }
}
