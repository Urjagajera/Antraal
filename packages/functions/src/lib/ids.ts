/** Short random ID (12 hex chars) for projects, plans and audit entries. Safe in keys and URLs. */
export function newId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 12);
}
