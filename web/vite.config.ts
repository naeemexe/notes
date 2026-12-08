import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Dev: Vite on :5173 proxies the API to the notes server on :5180 (run `npm run server`).
// Vite's root is web/ (`vite web`), so the build lands in web/dist, which server/server.mjs serves..
export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    proxy: {
      '/api': 'http://localhost:5180',
      '/files': 'http://localhost:5180',
    },
  },
})
