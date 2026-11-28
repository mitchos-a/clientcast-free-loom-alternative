import { spawn } from 'node:child_process';

/** Open an https URL in Google Chrome (falls back to the default browser). */
export function openExternal(url) {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error('Only https links can be opened');
  return new Promise((resolve) => {
    const tryOpen = (args, next) => {
      const child = spawn('open', args, { stdio: 'ignore' });
      child.on('error', () => (next ? next() : resolve(false)));
      child.on('exit', (code) => (code === 0 ? resolve(true) : next ? next() : resolve(false)));
    };
    tryOpen(['-a', 'Google Chrome', u.href], () => tryOpen([u.href], null));
  });
}
