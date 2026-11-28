import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function obsConfigPath() {
  return process.env.CLIENTCAST_OBS_CONFIG
    || path.join(os.homedir(), 'Library', 'Application Support', 'obs-studio', 'plugin_config', 'obs-websocket', 'config.json');
}

/** Read OBS's saved obs-websocket settings (read-only; never modified). */
export function detectObsConfig(file = obsConfigPath()) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      found: true,
      enabled: !!c.server_enabled,
      port: Number(c.server_port) || 4455,
      authRequired: !!c.auth_required,
      password: typeof c.server_password === 'string' ? c.server_password : '',
      file,
    };
  } catch (err) {
    return {
      found: false,
      error: err.code === 'ENOENT' ? 'OBS WebSocket settings file not found' : 'Could not read the OBS WebSocket settings file',
      file,
    };
  }
}
