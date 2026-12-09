// Values set with `wrangler secret put`. wrangler.toml does not list them, so
// `wrangler types` cannot generate them.
export interface Secrets {
	MOTION_API_KEY: string;
	MOTION_WORKSPACE_ID: string;
	GITHUB_USER_ID: string;
	GITHUB_WEBHOOK_SECRET: string;
}

// Bindings declared in wrangler.toml (such as DB) come from the generated
// Cloudflare.Env in worker-configuration.d.ts.
export interface Env extends Cloudflare.Env, Secrets {}
