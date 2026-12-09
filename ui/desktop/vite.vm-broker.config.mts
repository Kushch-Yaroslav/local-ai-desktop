// Main-only development build; no renderer or production toggle.
import { defineConfig } from 'vite';
import { builtinModules } from 'node:module';

export default defineConfig({
  build: {
    outDir: '.vite/vm-broker',
    lib: { entry: 'src/main.ts', formats: ['cjs'], fileName: () => 'main.cjs' },
    rollupOptions: { external: ['electron', ...builtinModules, ...builtinModules.map(name => `node:${name}`)] },
  },
});
