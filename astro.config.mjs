// @ts-check
import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

// https://astro.build/config
export default defineConfig({
  site: 'https://rntransportesbh.com.br',
  vite: {
    plugins: [tailwindcss()],
    // Scripts sempre em arquivos: a CSP (vercel.json) bloqueia scripts embutidos no HTML.
    build: { assetsInlineLimit: 0 }
  }
});
