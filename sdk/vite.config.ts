/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import dts from "vite-plugin-dts";
import tsconfigPaths from "vite-tsconfig-paths";

export default defineConfig({
  test: {
    // `sdk-react` has no unit test runner of its own, so its tests run here.
    include: ["src/**/*.spec.ts", "../sdk-react/src/**/*.test.ts"],
    alias: {
      "@animaapp/anima-sdk": new URL("./src/index.ts", import.meta.url)
        .pathname,
    },
  },
  build: {
    lib: {
      entry: "./src/index.ts",
      formats: ["cjs", "es"],
      fileName: "index",
    },
    outDir: "./dist",
    emptyOutDir: true,
    target: "es6",
    sourcemap: true,
  },
  plugins: [
    tsconfigPaths(),
    dts({
      rollupTypes: true,
      insertTypesEntry: true,
    }),
  ],
});
