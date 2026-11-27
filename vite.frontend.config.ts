import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import { createRequire } from 'node:module';

const desktopDir = import.meta.dirname;
const frontendRoot = path.resolve(desktopDir, '../frontend');
const desktopNodeModules = path.resolve(desktopDir, 'node_modules');
const requireFromDesktop = createRequire(path.join(desktopDir, 'package.json'));

// Ensure CSS/PostCSS/Tailwind resolvers also discover packages inside desktop-app/node_modules
process.env.NODE_PATH = process.env.NODE_PATH
  ? `${desktopNodeModules}${path.delimiter}${process.env.NODE_PATH}`
  : desktopNodeModules;

/**
 * Resolves bare module imports originating from the read-only ../frontend tree
 * against desktop-app/node_modules so ../frontend remains 100% untouched.
 */
function resolveDesktopNodeModulesPlugin(): Plugin {
  return {
    name: 'smartcampus-resolve-desktop-node-modules',
    enforce: 'pre',
    resolveId(source) {
      if (
        source.startsWith('.') ||
        source.startsWith('/') ||
        source.startsWith('\0') ||
        source.startsWith('@/') ||
        source.startsWith('virtual:') ||
        source.startsWith('http://') ||
        source.startsWith('https://') ||
        path.isAbsolute(source)
      ) {
        return null;
      }
      try {
        return requireFromDesktop.resolve(source);
      } catch {
        return null;
      }
    },
  };
}

const apiTarget = process.env.SMARTCAMPUS_API_URL || 'http://localhost:8001';
const wsTarget =
  process.env.SMARTCAMPUS_WS_URL ||
  apiTarget.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');

export default defineConfig({
  root: frontendRoot,
  cacheDir: path.resolve(desktopNodeModules, '.vite-smartcampus'),
  plugins: [resolveDesktopNodeModulesPlugin(), react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(frontendRoot, './src'),
      'tailwindcss': path.resolve(desktopNodeModules, 'tailwindcss/index.css'),
      'react/jsx-runtime': path.resolve(desktopNodeModules, 'react/jsx-runtime.js'),
      'react/jsx-dev-runtime': path.resolve(desktopNodeModules, 'react/jsx-dev-runtime.js'),
      'react-dom/client': path.resolve(desktopNodeModules, 'react-dom/client.js'),
      'react': path.resolve(desktopNodeModules, 'react'),
      'react-dom': path.resolve(desktopNodeModules, 'react-dom'),
      'three': path.resolve(desktopNodeModules, 'three'),
      'lucide-react': path.resolve(desktopNodeModules, 'lucide-react'),
    },
  },
  build: {
    outDir: path.resolve(desktopDir, 'dist-renderer'),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    fs: {
      allow: [frontendRoot, desktopDir],
    },
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/ws': {
        target: wsTarget,
        ws: true,
      },
    },
  },
});
