import { JsonStore } from './store.js';

export const SETTINGS_DEFAULTS = {
  obs: { host: '127.0.0.1', port: 4455, password: '', source: 'manual', autoConnect: true },
  selectedClientId: null,
  cleanupDefault: false,
  setupSeenAt: null,
  draftTitle: '',
};

export class Settings {
  constructor(file) { this.store = new JsonStore(file, SETTINGS_DEFAULTS); }
  get() { return this.store.load(); }
  /** View that is safe to send to the UI: no OBS password. */
  publicView() {
    const s = this.get();
    return {
      obs: { host: s.obs.host, port: s.obs.port, hasPassword: !!s.obs.password, source: s.obs.source, autoConnect: s.obs.autoConnect },
      selectedClientId: s.selectedClientId,
      cleanupDefault: !!s.cleanupDefault,
      setupSeenAt: s.setupSeenAt,
      draftTitle: s.draftTitle || '',
    };
  }
  setObs({ host, port, password, source }) {
    return this.store.update((s) => {
      if (typeof host === 'string' && host.trim()) s.obs.host = host.trim();
      if (port !== undefined) {
        const p = Number(port);
        if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('OBS port must be between 1 and 65535');
        s.obs.port = p;
      }
      if (typeof password === 'string') s.obs.password = password;
      if (source) s.obs.source = source;
      return s.obs;
    });
  }
  setSelectedClient(id) { return this.store.update((s) => { s.selectedClientId = id; return id; }); }
  setCleanupDefault(v) { return this.store.update((s) => { s.cleanupDefault = !!v; return s.cleanupDefault; }); }
  setDraftTitle(t) { return this.store.update((s) => { s.draftTitle = t; return t; }); }
  markSetupSeen() { return this.store.update((s) => { s.setupSeenAt = new Date().toISOString(); }); }
}
