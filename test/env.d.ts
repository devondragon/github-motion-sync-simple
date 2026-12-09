import type { D1Migration } from "cloudflare:test";
import type { Secrets } from "../src/env";

// Adds the secrets and the test-only migrations binding (set in
// vitest.config.mts) to the generated Cloudflare.Env, which the
// `cloudflare:workers` env export uses.
declare global {
	namespace Cloudflare {
		interface Env extends Secrets {
			TEST_MIGRATIONS: D1Migration[];
		}
	}
}
