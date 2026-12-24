import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  const devHost = env.VITE_DEV_HOST || '127.0.0.1';
  const apiProxyTarget = env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:8080';
  let android = false;

  return {
    plugins: [
      react(),
      {
        // Each build links its own fonts here: a conditional import would still emit the
        // other build's font files. The APK also has no use for the Web's look and artwork.
        name: 'spark-clients',
        configResolved: (config) => {
          android = config.base === '/_spark_apk/';
        },
        transformIndexHtml: {
          order: 'pre',
          handler: () => [{
            tag: 'link',
            attrs: { rel: 'stylesheet', href: `/src/styles/${android ? 'android' : 'web'}-fonts.css` },
          }],
        },
        load: (id) => (android && id.endsWith('/styles/qingye.css') ? '' : undefined),
      },
    ],
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('/node_modules/@tiptap/') || id.includes('/node_modules/prosemirror')) {
              return 'tiptap';
            }
            if (id.includes('/node_modules/@tanstack/')) {
              return 'query';
            }
            if (
              id.includes('/node_modules/react/') ||
              id.includes('/node_modules/react-dom/') ||
              id.includes('/node_modules/react-router')
            ) {
              return 'react';
            }
          },
        },
      },
    },
    server: {
      host: devHost,
      port: 5173,
      strictPort: true,
      // Brand and journal artwork is shared by every client and lives at the repository root.
      fs: { allow: ['.', '../../assets'] },
      proxy: {
        '/api': {
          target: apiProxyTarget,
          changeOrigin: false,
        },
      },
    },
  };
});
