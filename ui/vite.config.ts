import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [react()],
	server: {
		port: 5175,
		proxy: {
			"/v1": {
				// BC_API_PORT lets a second stack (demos, tests) point its own
				// UI at its own engine without editing this file
				target: `http://127.0.0.1:${process.env.BC_API_PORT ?? 8081}`,
				ws: true,
			},
		},
	},
});
