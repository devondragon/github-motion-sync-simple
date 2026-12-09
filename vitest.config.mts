import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
	const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

	return {
		plugins: [
			cloudflareTest({
				wrangler: { configPath: "./wrangler.toml" },
				remoteBindings: false,
				miniflare: {
					// Vitest's own runtime imports node:* modules. The Worker does not
					// need this flag, so it is set for tests only.
					compatibilityFlags: ["nodejs_compat"],
					bindings: {
						// Test-only values for the Worker's secrets and vars.
						GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
						GITHUB_USER_ID: "octocat",
						MOTION_API_KEY: "test-motion-key",
						MOTION_WORKSPACE_ID: "ws_test",
						// Read in Node by readD1Migrations, applied in test/apply-migrations.ts.
						TEST_MIGRATIONS: migrations,
					},
				},
			}),
		],
		test: {
			setupFiles: ["./test/apply-migrations.ts"],
		},
	};
});
