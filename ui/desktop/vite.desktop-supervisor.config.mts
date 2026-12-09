// Normal Desktop entrypoint, static renderer, no second inference owner/dev server.
import { defineConfig } from 'vite';
import { builtinModules } from 'node:module';
export default defineConfig({
  // Main must resolve Node entrypoints (not electron-log/renderer or ws/browser).
  resolve:{conditions:['node'],mainFields:['module','main']},
  define:{MAIN_WINDOW_VITE_DEV_SERVER_URL:'undefined',MAIN_WINDOW_VITE_NAME:JSON.stringify('main_window')},
  build:{outDir:'.vite/build',emptyOutDir:false,
    lib:{entry:'src/main.ts',formats:['cjs'],fileName:()=> 'main.js'},
    rollupOptions:{external:['electron',...builtinModules,...builtinModules.map(n=>`node:${n}`)]}},
});
