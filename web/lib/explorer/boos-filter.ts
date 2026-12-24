/**
 * Pure filtering helpers for the /boos account directory: role filters (named, validators,
 * programs, hide-system) and case-insensitive search across names, address, and system role.
 */
import type { DirectoryAccount } from "./types";

export type BoosRoleFilter = "all" | "named" | "validators" | "programs" | "hide-system";

export interface DirectoryRoleCounts {
  total: number;
  named: number;
  validators: number;
  programs: number;
  system: number;
}

export function countDirectoryRoles(rows: readonly DirectoryAccount[]): DirectoryRoleCounts {
  let named = 0;
  let validators = 0;
  let programs = 0;
  let system = 0;
  for (const r of rows) {
    if (r.names.length > 0) named++;
    if (r.validator) validators++;
    if (r.program) programs++;
    if (r.system) system++;
  }
  return { total: rows.length, named, validators, programs, system };
}

export function filterDirectoryAccounts(
  rows: readonly DirectoryAccount[],
  opts: { role?: BoosRoleFilter; query?: string } = {},
): DirectoryAccount[] {
  const role = opts.role ?? "all";
  const needle = (opts.query ?? "").trim().toLowerCase().replace(/^@/, "");

  return rows.filter((r) => {
    if (role === "named" && r.names.length === 0) return false;
    if (role === "validators" && !r.validator) return false;
    if (role === "programs" && !r.program) return false;
    if (role === "hide-system" && r.system) return false;

    if (needle) {
      const matchesName = r.names.some((n) => n.toLowerCase().includes(needle));
      const matchesAddr = r.account.address.toLowerCase().includes(needle);
      const matchesLabel = (r.account.name ?? "").toLowerCase().includes(needle);
      const matchesSystem = (r.system ?? "").toLowerCase().includes(needle);
      if (!matchesName && !matchesAddr && !matchesLabel && !matchesSystem) return false;
    }

    return true;
  });
}
