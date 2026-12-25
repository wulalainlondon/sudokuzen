import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
// @ts-expect-error Build helper is intentionally shared with Node release scripts.
import { appEditionPlugin, selectedEdition } from './scripts/app-edition-build.mjs';

const deployTarget = process.env.DEPLOY_TARGET;
const base = deployTarget === 'github-pages' ? '/sudokuzen/' : '/';

/** Lists that src/firebase/downloadFirst.ts gets, and the module whose dynamic imports each list covers. */
const downloadLists = {
  __SDK_FILES__: '/src/firebase/runtime.ts',
  __REPLAY_SYNC_FILES__: '/src/firebase/replaySyncLoader.ts',
};

/** Fills in the lists with every file those imports need, apart from the ones the page starts with. */
function downloadListsPlugin(): Plugin {
  const filled = new Set<string>();
  return {
    name: 'download-lists',
    apply: 'build',
    // File names are still placeholders here, so the final names become part of this chunk's own hash.
    renderChunk(code, _chunk, _options, { chunks }) {
      const withImports = (names: string[], files = new Set<string>()): Set<string> => {
        for (const name of names) {
          if (files.has(name) || !chunks[name]) continue;
          files.add(name);
          withImports(chunks[name].imports, files);
        }
        return files;
      };
      const all = Object.values(chunks);
      const startup = withImports(all.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName));
      let output = code;
      for (const [marker, source] of Object.entries(downloadLists)) {
        if (!code.includes(marker)) continue;
        let files: string[] = [];
        if (selectedEdition() === 'pwa') {
          const importer = [...this.getModuleIds()].find((id) => id.endsWith(source));
          const targets = importer ? this.getModuleInfo(importer)!.dynamicallyImportedIds : [];
          const entries = targets.map((id) => {
            const chunk = all.find((item) => item.facadeModuleId === id || item.moduleIds.includes(id));
            return chunk?.fileName ?? this.error(`No file contains ${id}`);
          });
          files = [...withImports(entries)].filter((name) => !startup.has(name));
          if (!files.length) this.error(`${marker} would be empty`);
        }
        output = output.replaceAll(marker, JSON.stringify(files));
        filled.add(marker);
      }
      return output === code ? null : { code: output, map: null };
    },
    generateBundle() {
      if (selectedEdition() !== 'pwa') return;
      for (const marker of Object.keys(downloadLists))
        if (!filled.has(marker)) this.error(`${marker} was not found in the build`);
    },
  };
}

export default defineConfig(({ mode, command }) => ({
  define: {
    ...(mode === 'test' ? {} : { 'import.meta.env.VITE_APP_EDITION': JSON.stringify(selectedEdition()) }),
    ...(command === 'serve' ? Object.fromEntries(Object.keys(downloadLists).map((marker) => [marker, '[]'])) : {}),
  },
  base,
  plugins: mode === 'test' ? [react()] : [react(), appEditionPlugin(__dirname), downloadListsPlugin()],
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') },
  },
  test: {
    include: ['tests/**/*.spec.ts'],
    exclude: ['e2e/**', '.claude/**', 'node_modules/**'],
  },
  server: {
    host: true,
    port: 5173,
  },
  build: {
    manifest: true,
    target: 'es2022',
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      onwarn(warning, warn) {
        const msg = warning.message || '';
        // Existing app architecture intentionally mixes static + dynamic imports
        // for warm-start paths. Keep build output clean by suppressing this
        // non-actionable chunking notice.
        if (msg.includes('dynamically imported by') && msg.includes('will not move module into another chunk')) {
          return;
        }
        // index.html includes legacy non-module scripts on purpose.
        if (msg.includes('can\'t be bundled without type="module" attribute')) {
          return;
        }
        warn(warning);
      },
      output: {
        manualChunks(id) {
          // Keep stable libraries and the largest feature domains independently
          // cacheable. These boundaries only affect delivery; runtime behavior
          // and the chapter rollout remain unchanged.
          if (id.includes('/node_modules/react/') || id.includes('/node_modules/react-dom/')) {
            return 'vendor-react';
          }
          if (id.includes('/src/i18n/locale/')) return 'locale-data';
          if (id.includes('/src/solver/')) return 'solver';
          if (id.endsWith('/src/features/skills/castChoreography.ts')) return 'skill-choreography';
          if (id.includes('/src/features/skills/')) {
            const runtimeFiles = [
              'skillRuntime.ts',
              'skillController.ts',
              'candidateTrackingController.ts',
              'skillRegistry.ts',
              'skillPanelUI.ts',
              'types.ts',
            ];
            if (!runtimeFiles.some((file) => id.endsWith('/' + file))) return 'skill-detectors';
          }
          if (
            id.includes('/src/features/skills/') ||
            id.endsWith('/src/features/chainMapPanel.ts') ||
            id.endsWith('/src/features/chainTracePanel.ts') ||
            id.endsWith('/src/features/strongLinkPanel.ts')
          ) {
            return 'feature-skills';
          }
          if (id.includes('/src/features/duo/')) return 'feature-duo';
          if (id.includes('/src/features/wild/')) return 'feature-world';
          return undefined;
        },
      },
    },
  },
}));
