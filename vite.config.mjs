import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { wardrobeImportApi } from "./scripts/import-job-api.mjs";
import { responsiveImageApi } from "./scripts/responsive-image-api.mjs";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  return {
    build: {
      target: "es2022",
      modulePreload: { polyfill: false },
    },
    optimizeDeps: {
      include: ["react", "react-dom/client"],
    },
    server: {
      host: "0.0.0.0",
      // Fail instead of moving to the next port: a second server on 5174 would work on the same data folder,
      // doubling every AI job and racing the first one's saves, while the app keeps talking to 5173.
      strictPort: true,
      // ".local" lets the iOS app reach this Mac by its Bonjour name, e.g. my-mac.local.
      allowedHosts: [".local"],
      warmup: {
        clientFiles: ["./src/main.jsx"],
      },
    },
    preview: {
      host: "0.0.0.0",
      port: 4173,
      allowedHosts: ["localhost"],
    },
    plugins: [react(), responsiveImageApi(), wardrobeImportApi({ env })],
  };
});
