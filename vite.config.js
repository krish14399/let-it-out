import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  // Relative base => works at a domain root (Vercel/Netlify/Cloudflare)
  // AND under a subpath (GitHub Pages: username.github.io/repo-name/).
  base: "./",
  plugins: [react()],
});
