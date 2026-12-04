import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Only the 1.x browser fixture is needed for comparing shell layouts.
export default defineConfig({ plugins: [react()], cacheDir: "node_modules/.vite-audit-reference" });
