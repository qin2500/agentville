// Vite plugin for the village engine package (@matthxie/switchboard-city): its files may be served from outside the web
// root (a file: dependency is a symlink to another folder), and it is not pre-bundled, so its lazy art imports and
// import.meta.url stay as they are.
import fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchForWorkspaceRoot } from 'vite';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const VILLAGE_DIR = fs.realpathSync(resolve(ROOT, 'node_modules/@matthxie/switchboard-city'));

export default function villagePackage() {
  return {
    name: 'village-package',
    config: () => ({
      optimizeDeps: { exclude: ['@matthxie/switchboard-city'] },
      server: { fs: { allow: [searchForWorkspaceRoot(ROOT), VILLAGE_DIR] } },
    }),
  };
}
