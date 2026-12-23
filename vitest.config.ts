import { realpathSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// VS Code on Windows can start shells in `c:\` instead of `C:\`, which makes Vitest load itself twice.
export default defineConfig({ root: realpathSync.native(process.cwd()) });
