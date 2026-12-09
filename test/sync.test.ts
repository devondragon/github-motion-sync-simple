import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_STATUS,
	REPO,
	RESOLVED_STATUS,
	SENDER,
	WORKSPACE_ID,
	issuePayload,
	json,
	mockMotion,
	resetDatabase,
	rows,
	sendIssueEvent,
} from "./helpers";
import { insertWorkspaceData } from "../src/database";

const ISSUE_URL = `https://github.com/${REPO.full_name}/issues/1`;

beforeEach(async () => {
	await resetDatabase();
});

afterEach(() => {
	vi.restoreAllMocks();
});

// Runs an "opened" event against an empty database so the repo, project and
// task mappings exist. Returns the Motion mock used for it.
async function seedOpenedIssue() {
	const motion = mockMotion();
	const res = await sendIssueEvent(issuePayload("opened"));
	expect(res.status).toBe(200);
	vi.restoreAllMocks();
	return motion;
}

describe("first issue in a new repo", () => {
	it("caches statuses, creates a project and a task, and stores the mappings", async () => {
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("opened"));

		expect(res.status).toBe(200);
		expect(await res.text()).toBe("Event processed");

		// Motion requests, in order.
		expect(motion.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			`GET statuses?workspaceId=${WORKSPACE_ID}`,
			"POST projects",
			"POST tasks",
		]);
		for (const call of motion.calls) {
			expect(call.headers.get("X-API-Key")).toBe(env.MOTION_API_KEY);
		}
		expect(motion.calls[1].body).toEqual({ name: REPO.name, workspaceId: WORKSPACE_ID });
		expect(motion.calls[2].body).toEqual({
			name: "Found a bug",
			description: `${ISSUE_URL}\n\nSteps to reproduce`,
			status: DEFAULT_STATUS,
			projectId: "proj_1",
			workspaceId: WORKSPACE_ID,
		});

		// D1 rows.
		expect(await rows("motion_workspace")).toEqual([
			{ motion_workspace_id: WORKSPACE_ID, github_user_id: null, default_status: DEFAULT_STATUS, resolve_status: RESOLVED_STATUS },
		]);
		// D1 binds JS numbers as REAL, so numeric GitHub IDs land in these TEXT
		// columns as "<n>.0". Lookups bind the same numbers, so they still match.
		expect(await rows("repo_project_map")).toEqual([
			{
				github_repo_id: `${REPO.id}.0`,
				github_repo_name: REPO.name,
				github_repo_full_name: REPO.full_name,
				motion_project_id: "proj_1",
				github_user_id: SENDER,
			},
		]);
		const tasks = await rows("issue_task_map");
		expect(tasks).toHaveLength(1);
		expect(tasks[0]).toMatchObject({ github_issue_id: "1001.0", github_user_id: SENDER, motion_task_id: "task_1" });
	});

	// Pins the current behavior described in #29. The #29 fix makes this test
	// fail; delete it in that fix (the it.fails test below covers the fix).
	it("currently stores the Motion project ID in issue_task_map.github_repo_id (see #29)", async () => {
		mockMotion();
		expect((await sendIssueEvent(issuePayload("opened"))).status).toBe(200);
		const [task] = await rows("issue_task_map");
		expect(task.github_repo_id).toBe("proj_1");
	});

	it("creates a new issue that is already closed with the resolved status", async () => {
		const motion = mockMotion();
		await sendIssueEvent(issuePayload("opened", { state: "closed" }));
		expect(motion.find("POST", "tasks")[0].body.status).toBe(RESOLVED_STATUS);
	});

	it("returns 500 when Motion rejects the task creation", async () => {
		mockMotion({ "POST tasks": () => new Response("boom", { status: 500 }) });
		const res = await sendIssueEvent(issuePayload("opened"));
		expect(res.status).toBe(500);
		expect(await rows("issue_task_map")).toHaveLength(0);
	});
});

describe("later events for a mapped issue", () => {
	it("PATCHes the existing task and creates no new task", async () => {
		await seedOpenedIssue();
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("edited", { title: "Found a bigger bug", body: "More detail" }));

		expect(res.status).toBe(200);
		expect(motion.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET projects/proj_1", "PATCH tasks/task_1"]);
		// workspaceId is stripped from PATCH bodies.
		expect(motion.calls[1].body).toEqual({
			name: "Found a bigger bug",
			description: `${ISSUE_URL}\n\nMore detail`,
			status: DEFAULT_STATUS,
			projectId: "proj_1",
		});
		expect(motion.find("POST", "")).toHaveLength(0);
		expect(await rows("issue_task_map")).toHaveLength(1);
	});

	it("sets the resolved status when the issue is closed", async () => {
		await seedOpenedIssue();
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("closed", { state: "closed" }));

		expect(res.status).toBe(200);
		const [patch] = motion.find("PATCH", "tasks/task_1");
		expect(patch.body.status).toBe(RESOLVED_STATUS);
	});

	it("sets the default status again when the issue is reopened", async () => {
		await seedOpenedIssue();
		const motion = mockMotion();
		await sendIssueEvent(issuePayload("reopened", { state: "open" }));
		expect(motion.find("PATCH", "tasks/task_1")[0].body.status).toBe(DEFAULT_STATUS);
	});

	// #27: when the mapped task was deleted in Motion, the 404 fallback creates a
	// new task and must repoint the existing mapping row at it.
	it("recreates the task and updates the mapping when Motion returns 404 for the task (#27)", async () => {
		await seedOpenedIssue();
		mockMotion({
			"PATCH tasks/*": () => new Response("not found", { status: 404 }),
			"POST tasks": () => json({ id: "task_new" }),
		});

		const res = await sendIssueEvent(issuePayload("edited"));

		expect(res.status).toBe(200);
		const tasks = await rows("issue_task_map");
		expect(tasks).toHaveLength(1);
		expect(tasks[0]).toMatchObject({ github_issue_id: "1001.0", github_user_id: SENDER, motion_task_id: "task_new" });
		vi.restoreAllMocks();

		// The next event PATCHes the new task and creates nothing.
		const motion = mockMotion();
		expect((await sendIssueEvent(issuePayload("edited", { title: "Still a bug" }))).status).toBe(200);
		expect(motion.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET projects/proj_1", "PATCH tasks/task_new"]);
	});

	// Known bug #31: every issues action PATCHes the task with a status, so a
	// label change resets a task the user moved in Motion.
	it.fails("does not reset the task status on a labeled event (#31)", async () => {
		await seedOpenedIssue();
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("labeled"));

		expect(res.status).toBe(200);
		for (const patch of motion.find("PATCH", "tasks/")) {
			expect(patch.body).not.toHaveProperty("status");
		}
	});
});

describe("project missing in Motion", () => {
	it("creates a new project and updates the repo mapping when Motion returns 404", async () => {
		await seedOpenedIssue();
		const motion = mockMotion({
			"GET projects/*": () => new Response("not found", { status: 404 }),
			"POST projects": () => json({ id: "proj_new", name: REPO.name, workspaceId: WORKSPACE_ID }),
		});

		const res = await sendIssueEvent(issuePayload("edited"));

		expect(res.status).toBe(200);
		expect(motion.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"GET projects/proj_1",
			"POST projects",
			"PATCH tasks/task_1",
		]);
		expect(motion.calls[2].body.projectId).toBe("proj_new");
		const [mapping] = await rows("repo_project_map");
		expect(mapping.motion_project_id).toBe("proj_new");
	});
});

// #30: a repo mapping can exist without a cached motion_workspace row, for
// example after MOTION_WORKSPACE_ID changes.
describe("workspace statuses not cached", () => {
	// Bind the repo ID as a number, as the Worker does, so the lookup matches.
	async function seedRepoMappingOnly() {
		await env.DB.prepare(
			"INSERT INTO repo_project_map (github_repo_id, github_repo_name, github_repo_full_name, motion_project_id, github_user_id) VALUES (?, ?, ?, ?, ?)"
		)
			.bind(REPO.id, REPO.name, REPO.full_name, "proj_existing", SENDER)
			.run();
	}

	it("fetches and caches statuses when the repo is mapped but the workspace row is missing (#30)", async () => {
		await seedRepoMappingOnly();
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("opened"));

		expect(res.status).toBe(200);
		expect(motion.find("GET", "statuses")).toHaveLength(1);
		const creates = motion.find("POST", "tasks");
		expect(creates).toHaveLength(1);
		expect(creates[0].body.status).toBe(DEFAULT_STATUS);
		expect(await rows("motion_workspace")).toEqual([
			{ motion_workspace_id: WORKSPACE_ID, github_user_id: null, default_status: DEFAULT_STATUS, resolve_status: RESOLVED_STATUS },
		]);
	});

	it("does not fetch statuses again once the workspace row is cached", async () => {
		await seedRepoMappingOnly();
		mockMotion();
		expect((await sendIssueEvent(issuePayload("opened"))).status).toBe(200);
		vi.restoreAllMocks();

		const motion = mockMotion();
		const res = await sendIssueEvent(issuePayload("edited", { title: "Still a bug" }));

		expect(res.status).toBe(200);
		expect(motion.find("GET", "statuses")).toHaveLength(0);
	});

	it("tolerates a second insert of the same workspace row", async () => {
		await insertWorkspaceData(env.DB, WORKSPACE_ID, DEFAULT_STATUS, RESOLVED_STATUS);
		await insertWorkspaceData(env.DB, WORKSPACE_ID, "Other", "Other");
		expect(await rows("motion_workspace")).toEqual([
			{ motion_workspace_id: WORKSPACE_ID, github_user_id: null, default_status: DEFAULT_STATUS, resolve_status: RESOLVED_STATUS },
		]);
	});

	it("returns 500 and writes no workspace row when the statuses fetch fails", async () => {
		await seedRepoMappingOnly();
		const motion = mockMotion({ "GET statuses*": () => new Response("boom", { status: 500 }) });

		const res = await sendIssueEvent(issuePayload("opened"));

		expect(res.status).toBe(500);
		expect(motion.find("POST", "tasks")).toHaveLength(0);
		expect(await rows("motion_workspace")).toHaveLength(0);
		expect(await rows("issue_task_map")).toHaveLength(0);
	});
});

describe("known bugs", () => {
	// Known bug #29: createMotionTask passes taskData.projectId as the repo ID.
	it.fails("stores the GitHub repo ID in issue_task_map.github_repo_id (#29)", async () => {
		mockMotion();
		const res = await sendIssueEvent(issuePayload("opened"));
		expect(res.status).toBe(200);
		const tasks = await rows("issue_task_map");
		expect(tasks).toHaveLength(1);
		const [task] = tasks;
		// Number() accepts both "1296269" and the "1296269.0" that D1 stores today.
		expect(Number(task.github_repo_id)).toBe(REPO.id);
	});

	// Known bug #32: the description is built with `${issue.body}`.
	it.fails("does not put the text \"null\" in the description when the issue body is null (#32)", async () => {
		const motion = mockMotion();
		const res = await sendIssueEvent(issuePayload("opened", { body: null }));
		expect(res.status).toBe(200);
		const creates = motion.find("POST", "tasks");
		expect(creates).toHaveLength(1);
		expect(creates[0].body.description).not.toContain("null");
	});
});
