import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: 5173, strictPort: true },
  // amazon-cognito-identity-js pulls in the `buffer` package, which expects Node's `global`.
  // The production build already handles it; the dev pre-bundle needs this mapping.
  optimizeDeps: { esbuildOptions: { define: { global: 'globalThis' } } },
});
