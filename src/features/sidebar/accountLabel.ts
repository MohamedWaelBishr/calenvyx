import type { Account } from "../../lib/types";

/**
 * Name used for an account's avatar initial. Accounts of one person usually share a first name, so the
 * design uses the email domain ("N" northwind.co, "G" gmail.com, "S" studio.dev) to tell them apart.
 */
export function avatarName(a: Pick<Account, "email" | "name">): string {
  const domain = a.email.split("@")[1]?.split(".")[0];
  return domain || a.name || a.email;
}

