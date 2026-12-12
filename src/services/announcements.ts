import type { DB } from '../db/database.js';
import { jsonArray } from '../utils/json.js';

/**
 * Owner announcements shown on the user's own config page.
 *
 * An announcement can target every user, a list of user ids, and one or more protocols (empty = all
 * protocols). Only enabled announcements that match the user are served; the public page never sees the
 * targeting rules, and an operator cannot create or change one (owner-only routes).
 */
export interface Announcement {
  id: number;
  title: string;
  body: string;
  protocols: string[];
  userIds: number[];
  enabled: boolean;
  createdBy: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AnnouncementInput {
  title: string;
  body: string;
  protocols: string[];
  userIds: number[];
  enabled: boolean;
}

export class AnnouncementService {
  constructor(private readonly db: DB) {}

  private map(r: any): Announcement {
    return {
      id: r.id,
      title: r.title,
      body: r.body,
      protocols: jsonArray<string>(r.protocols),
      userIds: jsonArray<number>(r.user_ids),
      enabled: !!r.enabled,
      createdBy: r.created_by ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
  }

  list(): Announcement[] {
    return (this.db.prepare('SELECT * FROM announcements ORDER BY enabled DESC, id DESC').all() as any[]).map((r) => this.map(r));
  }

  save(input: AnnouncementInput, actorId: number | null, id?: number): Announcement {
    const now = Date.now();
    const protocols = JSON.stringify(input.protocols);
    const userIds = JSON.stringify(input.userIds);
    if (id) {
      const r = this.db
        .prepare('UPDATE announcements SET title = ?, body = ?, protocols = ?, user_ids = ?, enabled = ?, updated_at = ? WHERE id = ?')
        .run(input.title, input.body, protocols, userIds, input.enabled ? 1 : 0, now, id);
      if (!r.changes) throw new Error('announcement not found');
    } else {
      const info = this.db
        .prepare('INSERT INTO announcements(title, body, protocols, user_ids, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(input.title, input.body, protocols, userIds, input.enabled ? 1 : 0, actorId, now, now);
      id = Number(info.lastInsertRowid);
    }
    return this.map(this.db.prepare('SELECT * FROM announcements WHERE id = ?').get(id));
  }

  remove(id: number): boolean {
    return this.db.prepare('DELETE FROM announcements WHERE id = ?').run(id).changes > 0;
  }

  /** Enabled announcements that apply to this user (audience and protocol match). */
  forUser(user: { id: number; allowedProtocols: string[] }): Array<{ id: number; title: string; body: string }> {
    return this.list()
      .filter((a) => a.enabled)
      .filter((a) => !a.userIds.length || a.userIds.includes(user.id))
      .filter((a) => !a.protocols.length || a.protocols.some((p) => user.allowedProtocols.includes(p)))
      .map((a) => ({ id: a.id, title: a.title, body: a.body }));
  }
}
