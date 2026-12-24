import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  const devHost = env.VITE_DEV_HOST || '127.0.0.1';
  const apiProxyTarget = env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:8080';

  return {
    plugins: [
      react(),
      {
        // A conditional import still emits the font binaries into the desktop build.
        name: 'spark-android-fonts',
        apply: (config) => config.base === '/_spark_apk/',
        transformIndexHtml: {
          order: 'pre',
          handler: () => [{ tag: 'link', attrs: { rel: 'stylesheet', href: '/src/styles/android-fonts.css' } }],
        },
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
      proxy: {
        '/api': {
          target: apiProxyTarget,
          changeOrigin: false,
        },
      },
    },
  };
});
