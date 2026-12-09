import { env } from "cloudflare:workers";
import { vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";

export const MOTION_API = "https://api.usemotion.com/v1/";
export const SENDER = "octocat";
export const WORKSPACE_ID = "ws_test";
export const DEFAULT_STATUS = "Todo";
export const RESOLVED_STATUS = "Completed";

export const REPO = {
	id: 1296269,
	name: "hello-world",
	full_name: "octocat/hello-world",
};

// Computes the X-Hub-Signature-256 header value for a body, as GitHub does.
export async function sign(body: string, secret: string = env.GITHUB_WEBHOOK_SECRET): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"]
	);
	const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
	const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `sha256=${hex}`;
}

interface WebhookOptions {
	event?: string;
	// Overrides the computed signature header; null omits the header.
	signature?: string | null;
}

export async function webhookRequest(payload: unknown, options: WebhookOptions = {}): Promise<Request> {
	const body = typeof payload === "string" ? payload : JSON.stringify(payload);
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"X-GitHub-Event": options.event ?? "issues",
	};
	const signature = options.signature === undefined ? await sign(body) : options.signature;
	if (signature !== null) headers["X-Hub-Signature-256"] = signature;
	return new Request("https://worker.example/", { method: "POST", headers, body });
}

// Calls the Worker's fetch handler with the test bindings, optionally overridden.
export function callWorker(request: Request, overrides: Partial<Env> = {}): Promise<Response> {
	return worker.fetch(request, { ...env, ...overrides });
}

export async function sendIssueEvent(payload: unknown): Promise<Response> {
	return callWorker(await webhookRequest(payload));
}

interface IssueOverrides {
	id?: number;
	number?: number;
	title?: string;
	body?: string | null;
	state?: string;
}

export function issuePayload(action: string, issue: IssueOverrides = {}, sender: string = SENDER) {
	const number = issue.number ?? 1;
	return {
		action,
		issue: {
			id: issue.id ?? 1001,
			number,
			title: issue.title ?? "Found a bug",
			body: issue.body === undefined ? "Steps to reproduce" : issue.body,
			state: issue.state ?? "open",
			html_url: `https://github.com/${REPO.full_name}/issues/${number}`,
		},
		repository: { ...REPO },
		sender: { login: sender },
	};
}

export interface RecordedCall {
	method: string;
	// Path and query relative to the Motion API base, e.g. "tasks/task_1".
	path: string;
	headers: Headers;
	body: any;
}

type Handler = (call: RecordedCall) => Response | Promise<Response>;

export function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

// Replaces global fetch with a router for Motion API routes. Any request that
// no route handles throws, so tests never reach the network. Routes are keyed
// "METHOD path", where path may end in "*" to match a prefix.
export function mockMotion(routes: Record<string, Handler> = {}) {
	const calls: RecordedCall[] = [];
	let taskCounter = 0;
	let projectCounter = 0;

	const defaults: Record<string, Handler> = {
		"GET statuses*": () =>
			json([
				{ name: "Backlog", isDefaultStatus: false, isResolvedStatus: false },
				{ name: DEFAULT_STATUS, isDefaultStatus: true, isResolvedStatus: false },
				{ name: RESOLVED_STATUS, isDefaultStatus: false, isResolvedStatus: true },
			]),
		"POST projects": (call) => json({ id: `proj_${++projectCounter}`, name: call.body.name, workspaceId: call.body.workspaceId }),
		"GET projects/*": (call) => json({ id: call.path.slice("projects/".length), name: REPO.name, workspaceId: WORKSPACE_ID }),
		"POST tasks": () => json({ id: `task_${++taskCounter}` }),
		"PATCH tasks/*": (call) => json({ id: call.path.slice("tasks/".length) }),
	};
	const all = { ...defaults, ...routes };

	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		if (!request.url.startsWith(MOTION_API)) {
			throw new Error(`Unexpected outbound request: ${request.method} ${request.url}`);
		}
		const text = await request.text();
		const call: RecordedCall = {
			method: request.method,
			path: request.url.slice(MOTION_API.length),
			headers: request.headers,
			body: text ? JSON.parse(text) : undefined,
		};
		calls.push(call);

		const key = `${call.method} ${call.path}`;
		const match =
			Object.keys(all).find((k) => k === key) ??
			Object.keys(all).find((k) => k.endsWith("*") && key.startsWith(k.slice(0, -1)));
		if (!match) throw new Error(`Unmocked Motion request: ${key}`);
		return all[match](call);
	});

	return {
		spy,
		calls,
		find: (method: string, pathPrefix: string) => calls.filter((c) => c.method === method && c.path.startsWith(pathPrefix)),
	};
}

export async function resetDatabase(): Promise<void> {
	await env.DB.batch([
		env.DB.prepare("DELETE FROM repo_project_map"),
		env.DB.prepare("DELETE FROM issue_task_map"),
		env.DB.prepare("DELETE FROM motion_workspace"),
	]);
}

export async function rows(table: "repo_project_map" | "issue_task_map" | "motion_workspace"): Promise<any[]> {
	const result = await env.DB.prepare(`SELECT * FROM ${table}`).all();
	return result.results;
}
