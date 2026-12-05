import { defineConfig } from "@playwright/test";
import base from "../../playwright.config";

export default defineConfig({
  ...base,
  testDir: ".",
  testMatch: "large-documents.bench.ts",
  workers: 1,
  retries: 0,
});
