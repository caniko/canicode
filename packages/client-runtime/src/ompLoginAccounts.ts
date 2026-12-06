import type { OmpLoginAccount, OmpLoginProvider } from "@t3tools/contracts";

export interface OmpServiceAccount extends OmpLoginAccount {
  readonly providerId: OmpLoginProvider["providerId"];
}

/** Login methods for the same service can share a credential store. */
export function serviceLoginAccounts(
  ways: ReadonlyArray<OmpLoginProvider>,
): ReadonlyArray<OmpServiceAccount> {
  const seen = new Set<number>();
  const accounts: Array<OmpServiceAccount> = [];
  for (const way of ways) {
    if (way.accounts === undefined) continue;
    for (const account of way.accounts) {
      if (seen.has(account.credentialId)) continue;
      seen.add(account.credentialId);
      accounts.push({ ...account, providerId: way.providerId });
    }
  }
  return accounts;
}
