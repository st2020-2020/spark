import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    // Each worker runs a full jsdom app. With one worker per core the flow
    // tests slowed about 2.5x and missed their timeouts; half the cores
    // finishes in about the same wall time without them.
    maxWorkers: '50%',
  },
});
