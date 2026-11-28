import { JsonStore } from './store.js';
import { newId } from './serial.js';

export class Clients {
  constructor(file) { this.store = new JsonStore(file, { clients: [] }); }
  list({ includeArchived = false } = {}) { const all = this.store.load().clients; return includeArchived ? all : all.filter((c) => !c.archivedAt); }
  get(id) { return this.list({ includeArchived: true }).find((c) => c.id === id) || null; }

  setArchived(id, archived) {
    return this.store.update((s) => {
      const c = s.clients.find((x) => x.id === id);
      if (!c) throw new Error('Client not found');
      c.archivedAt = archived ? new Date().toISOString() : null; c.updatedAt = new Date().toISOString();
      return c;
    });
  }

  /** Immutable snapshot used for recording sessions and jobs. */
  snapshot(id) {
    const c = this.get(id);
    if (!c) return null;
    return {
      clientId: c.id, clientName: c.name, folderId: c.folderId, folderUrl: c.folderUrl,
      folderName: c.folderName || null, resourceKey: c.resourceKey || null, driveId: c.driveId || null,
    };
  }

  upsert({ id, name, folderUrl, folderId, resourceKey, driveId, folderName, verifiedAt }) {
    if (!name || !String(name).trim()) throw new Error('Client name is required');
    if (!folderId) throw new Error('Folder must be verified before saving');
    return this.store.update((s) => {
      const now = new Date().toISOString();
      let c = id ? s.clients.find((x) => x.id === id) : null;
      if (id && !c) throw new Error('Client not found');
      if (!c) { c = { id: newId('client'), createdAt: now }; s.clients.push(c); }
      Object.assign(c, {
        name: String(name).trim(), folderUrl, folderId, resourceKey: resourceKey || null,
        driveId: driveId || null, folderName: folderName || null, verifiedAt: verifiedAt || now, updatedAt: now,
      });
      return c;
    });
  }
}
