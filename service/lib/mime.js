import path from 'node:path';
const MAP = {
  '.mkv': 'video/x-matroska', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.flv': 'video/x-flv',
  '.ts': 'video/mp2t', '.m4v': 'video/x-m4v', '.webm': 'video/webm', '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg',
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon',
};
export function mimeFor(file) { return MAP[path.extname(file).toLowerCase()] || 'application/octet-stream'; }
