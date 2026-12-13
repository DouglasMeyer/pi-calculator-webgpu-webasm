import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  // Relative asset URLs let the same build work at `/` and under a GitHub
  // Pages project path such as `/pi-calculator-webgpu-webasm/`.
  base: "./",
  plugins: [react()],
  server: {
    host: "127.0.0.1", // WebGPU requires a secure context (localhost or 127.0.0.1)
  },
});
