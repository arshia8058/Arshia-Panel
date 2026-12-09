/**
 * JSON reading that never takes the panel down.
 *
 * Settings, inbound rows, per-user protocol lists and custom-config overrides are stored as JSON text
 * in the database. A single corrupt value (manual edit, truncated write after a crash, a bad import)
 * must not throw inside `listInbounds()` / `adapterUsers()` — that would stop config generation for
 * every user, not just the broken row. Callers get a safe fallback and can treat the row as empty.
 */
export function safeJson<T>(text: string | null | undefined, fallback: T): T {
  if (text == null) return fallback;
  const s = String(text).trim();
  if (!s) return fallback;
  try {
    const v = JSON.parse(s);
    return v == null ? fallback : (v as T);
  } catch {
    return fallback;
  }
}

/** Same, for an array column: always returns an array (a non-array JSON value becomes the fallback). */
export function jsonArray<T = unknown>(text: string | null | undefined, fallback: T[] = []): T[] {
  const v = safeJson<unknown>(text, fallback);
  return Array.isArray(v) ? (v as T[]) : fallback;
}

/** Same, for an object column. */
export function jsonObject<T extends object>(text: string | null | undefined, fallback: T): T {
  const v = safeJson<unknown>(text, fallback);
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as T) : fallback;
}