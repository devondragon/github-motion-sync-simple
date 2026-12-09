import { CreationInProgress, getOrCreateProjectMapping, isSyncedAction, Issue, syncIssueToMotion } from './sync';
import { GitHubId } from './database';
import { Env } from './env';
import { errorMessage } from './errors';

// The parts of a GitHub webhook payload the sync reads. GitHub IDs stay numbers:
// existing D1 rows were written with the numeric IDs.
interface Repository {
	id: GitHubId;
	name: string;
	full_name: string;
}

interface IssuesPayload {
	action: string;
	repository: Repository;
	issue: Issue;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRepository(value: Record<string, unknown>): value is Record<string, unknown> & Repository {
	return typeof value.id === "number" && typeof value.name === "string" && typeof value.full_name === "string";
}

function isIssue(value: Record<string, unknown>): value is Record<string, unknown> & Issue {
	return (
		typeof value.id === "number" &&
		typeof value.title === "string" &&
		typeof value.state === "string" &&
		typeof value.html_url === "string" &&
		(value.body === undefined || value.body === null || typeof value.body === "string")
	);
}

// Returns the sender's login, or null if the payload has none.
function senderLogin(payload: Record<string, unknown>): string | null {
	const { sender } = payload;
	if (!isObject(sender) || typeof sender.login !== "string" || !sender.login) return null;
	return sender.login;
}

// Returns the typed payload, or an error message if it lacks the fields the sync uses.
function parseIssuesPayload(payload: Record<string, unknown>): IssuesPayload | string {
	const { action, repository, issue } = payload;
	if (typeof action !== "string") return "Missing action";
	if (!isObject(repository)) return "Missing repository";
	if (!isRepository(repository)) return "Invalid repository";
	if (!isObject(issue)) return "Missing issue";
	if (!isIssue(issue)) return "Invalid issue";
	return { action, repository, issue };
}

async function handleGitHubEvent(env: Env, githubEvent: string | null, payload: Record<string, unknown>): Promise<Response> {
	const githubUserId = senderLogin(payload);

	if (!githubUserId) return new Response("Sender not found", { status: 400 });
	// Currently we will reject issues from any user other than the one specified in the environment
	if (githubUserId != env.GITHUB_USER_ID) return new Response("Bad user", { status: 400 });

	const motionApiKey = env.MOTION_API_KEY;
	const workspaceId = env.MOTION_WORKSPACE_ID;

	if (githubEvent === "issues") {
		const parsed = parseIssuesPayload(payload);
		if (typeof parsed === "string") return new Response(parsed, { status: 400 });

		// Checked before any D1 or Motion call, so an ignored action creates no project or task.
		const { action, issue, repository } = parsed;
		if (!isSyncedAction(action)) return new Response(`Ignored action: ${action}`, { status: 200 });

		const repoId = repository.id;
		const repoName = repository.name;
		const repoFullName = repository.full_name;

		try {
			const projectId = await getOrCreateProjectMapping(env, repoId, repoName, repoFullName, workspaceId, motionApiKey, githubUserId);
			await syncIssueToMotion(env, action, issue, repoId, projectId, workspaceId, motionApiKey, githubUserId);
		} catch (error) {
			// Another delivery is creating the Motion task or project; this event is not applied (#28).
			if (error instanceof CreationInProgress) return new Response(error.message, { status: 202 });
			return new Response(`Error processing event: ${errorMessage(error)}`, { status: 500 });
		}
	}
	return new Response("Event processed", { status: 200 });
}

// Parses a hex string into bytes. Returns null if the string is not valid hex.
function hexToBytes(hex: string): Uint8Array | null {
	if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

// Verifies the X-Hub-Signature-256 header ("sha256=<hex>") against an HMAC-SHA256
// of the raw request body bytes (not re-encoded text). crypto.subtle.verify compares in constant time.
async function verifyGitHubSignature(secret: string, body: ArrayBuffer, signatureHeader: string | null): Promise<boolean> {
	if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
	const signature = hexToBytes(signatureHeader.slice("sha256=".length));
	if (!signature) return false;

	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"]
	);
	return crypto.subtle.verify("HMAC", key, signature, body);
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (request.method === "POST") {
			if (!env.GITHUB_WEBHOOK_SECRET) {
				console.error("GITHUB_WEBHOOK_SECRET is not configured; rejecting webhook request");
				return new Response("Server misconfigured", { status: 500 });
			}

			const body = await request.arrayBuffer();
			const signatureValid = await verifyGitHubSignature(
				env.GITHUB_WEBHOOK_SECRET,
				body,
				request.headers.get("X-Hub-Signature-256")
			);
			if (!signatureValid) return new Response("Invalid signature", { status: 401 });

			const githubEvent = request.headers.get("X-GitHub-Event");
			let payload: unknown;
			try {
				payload = JSON.parse(new TextDecoder().decode(body));
			} catch {
				return new Response("Invalid JSON", { status: 400 });
			}
			if (!isObject(payload)) return new Response("Invalid JSON", { status: 400 });
			return handleGitHubEvent(env, githubEvent, payload);
		}
		return new Response("Invalid request", { status: 400 });
	}
};
