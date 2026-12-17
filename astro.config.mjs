// @ts-check
import { defineConfig } from "astro/config";
import react from "@astrojs/react";
import icon from "astro-icon";
import mdx from "@astrojs/mdx";
import sitemap from "@astrojs/sitemap";
import tailwindcss from "@tailwindcss/vite";
import { SITE } from "./src/config/site.mjs";

// https://astro.build/config
export default defineConfig({
  site: SITE.url,
  // output: "static" is the default - pages are static unless they export prerender = false
  integrations: [
    react(),
    icon(),
    mdx(),
    sitemap({
      filter: (page) => {
        // Keep the sitemap to substantial pages: thin tag archives
        // (< 5 dispatches, noindexed in src/pages/tags/[tag].astro) and
        // one-post author profiles stay out. Keep this list in sync
        // with the >= 5-post threshold there.
        const indexableTags = new Set([
          "ai-ml", "architecture", "cuda", "cryptography", "devops",
          "ebpf", "go", "hardware", "infrastructure", "kernel",
          "kubernetes", "linux", "llm", "networking", "nftables",
          "open-source", "performance", "red-team", "security",
          "storage", "sysadmin", "wireguard",
        ]);
        const path = new URL(page).pathname.replace(/\/$/, "") || "/";
        if (path.startsWith("/tags/")) {
          return indexableTags.has(decodeURIComponent(path.slice("/tags/".length)));
        }
        if (path === "/events") {
          // Thin and currently stale (one completed meetup, one undated
          // seasonal listing); re-include when a dated upcoming event exists.
          return false;
        }
        if (path.startsWith("/author/")) {
          return path === "/author/joshua-cox";
        }
        return true;
      },
      serialize: (item) => {
        const url = item.url.replace(/\/$/, "");
        if (url === SITE.url) {
          item.priority = 1.0;
          item.changefreq = "daily";
        } else if (url === `${SITE.url}/blog` || url === `${SITE.url}/apps`) {
          item.priority = 0.9;
          item.changefreq = "daily";
        } else if (url.includes("/tags/")) {
          item.priority = 0.7;
          item.changefreq = "weekly";
        } else if (url.includes("/blog/")) {
          item.priority = 0.8;
          item.changefreq = "monthly";
        } else {
          item.priority = 0.5;
          item.changefreq = "monthly";
        }
        return item;
      },
    }),
  ],
  vite: {
    plugins: [tailwindcss()],
    build: {
      cssMinify: "lightningcss",
      minify: "terser",
      terserOptions: {
          compress: {
            drop_console: true, // Remove console.log in production
            drop_debugger: true,
          },
      },
    },
  },
  build: {
    inlineStylesheets: "auto",
    assets: "_assets",
  },
  compressHTML: true,
  image: {
    domains: [],
    remotePatterns: [],
  },
});
