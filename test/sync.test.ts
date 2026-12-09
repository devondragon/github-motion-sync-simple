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
	type RecordedCall,
} from "./helpers";
import { insertWorkspaceData } from "../src/database";
import { claimWait } from "../src/sync";

const ISSUE_URL = `https://github.com/${REPO.full_name}/issues/1`;
const defaultClaimWait = claimWait.wait;

beforeEach(async () => {
	await resetDatabase();
	// A request that loses a claim polls the mapping; tests do not sleep.
	claimWait.wait = async () => {};
});

afterEach(() => {
	vi.restoreAllMocks();
	claimWait.wait = defaultClaimWait;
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
				claimed_at: null,
			},
		]);
		const tasks = await rows("issue_task_map");
		expect(tasks).toHaveLength(1);
		expect(tasks[0]).toMatchObject({ github_issue_id: "1001.0", github_user_id: SENDER, motion_task_id: "task_1" });
	});

	// #29: github_repo_id holds the GitHub repo ID, bound as the same JS number
	// as repo_project_map.github_repo_id, so both columns store "<n>.0".
	it("stores the GitHub repo ID in issue_task_map.github_repo_id (#29)", async () => {
		mockMotion();
		const res = await sendIssueEvent(issuePayload("opened"));
		expect(res.status).toBe(200);
		const tasks = await rows("issue_task_map");
		expect(tasks).toHaveLength(1);
		const [mapping] = await rows("repo_project_map");
		expect(tasks[0].github_repo_id).toBe(`${REPO.id}.0`);
		expect(tasks[0].github_repo_id).toBe(mapping.github_repo_id);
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
	// #31: an edit sends only the name and description, so a status or project
	// the user set in Motion is left alone.
	it("PATCHes only the name and description on an edited event and creates no new task (#31)", async () => {
		await seedOpenedIssue();
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("edited", { title: "Found a bigger bug", body: "More detail" }));

		expect(res.status).toBe(200);
		expect(motion.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET projects/proj_1", "PATCH tasks/task_1"]);
		expect(motion.calls[1].body).toEqual({
			name: "Found a bigger bug",
			description: `${ISSUE_URL}\n\nMore detail`,
		});
		expect(motion.find("POST", "")).toHaveLength(0);
		expect(await rows("issue_task_map")).toHaveLength(1);
	});

	it("PATCHes the existing task with status when the issue is closed", async () => {
		await seedOpenedIssue();
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("closed", { state: "closed" }));

		expect(res.status).toBe(200);
		const [patch] = motion.find("PATCH", "tasks/task_1");
		// workspaceId is stripped from PATCH bodies.
		expect(patch.body).toEqual({
			name: "Found a bug",
			description: `${ISSUE_URL}\n\nSteps to reproduce`,
			status: RESOLVED_STATUS,
			projectId: "proj_1",
		});
		expect(motion.find("POST", "")).toHaveLength(0);
	});

	it("sets the default status again when the issue is reopened", async () => {
		await seedOpenedIssue();
		const motion = mockMotion();
		const res = await sendIssueEvent(issuePayload("reopened", { state: "open" }));
		expect(res.status).toBe(200);
		const [patch] = motion.find("PATCH", "tasks/task_1");
		expect(patch.body.status).toBe(DEFAULT_STATUS);
		expect(patch.body.name).toBe("Found a bug");
		expect(patch.body.description).toBe(`${ISSUE_URL}\n\nSteps to reproduce`);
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
		expect(tasks[0]).toMatchObject({
			github_issue_id: "1001.0",
			github_user_id: SENDER,
			motion_task_id: "task_new",
			github_repo_id: `${REPO.id}.0`,
		});
		vi.restoreAllMocks();

		// The next event PATCHes the new task and creates nothing.
		const motion = mockMotion();
		expect((await sendIssueEvent(issuePayload("edited", { title: "Still a bug" }))).status).toBe(200);
		expect(motion.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET projects/proj_1", "PATCH tasks/task_new"]);
	});

	// #31: a label change used to PATCH the task with a status, resetting a task
	// the user moved in Motion.
	it("does not reset the task status on a labeled event (#31)", async () => {
		await seedOpenedIssue();
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("labeled"));

		expect(res.status).toBe(200);
		for (const patch of motion.find("PATCH", "tasks/")) {
			expect(patch.body).not.toHaveProperty("status");
		}
	});
});

// #31: only opened, edited, closed and reopened sync.
describe("issue actions", () => {
	for (const action of ["labeled", "deleted", "assigned"]) {
		it(`ignores the ${action} action on a mapped issue without calling Motion or writing D1 (#31)`, async () => {
			await seedOpenedIssue();
			const before = {
				repos: await rows("repo_project_map"),
				tasks: await rows("issue_task_map"),
				workspaces: await rows("motion_workspace"),
			};
			const motion = mockMotion();

			const res = await sendIssueEvent(issuePayload(action));

			expect(res.status).toBe(200);
			expect(await res.text()).toBe(`Ignored action: ${action}`);
			expect(motion.calls).toHaveLength(0);
			expect(await rows("repo_project_map")).toEqual(before.repos);
			expect(await rows("issue_task_map")).toEqual(before.tasks);
			expect(await rows("motion_workspace")).toEqual(before.workspaces);
		});

		it(`creates no project or task for the ${action} action in a new repo (#31)`, async () => {
			const motion = mockMotion();

			const res = await sendIssueEvent(issuePayload(action));

			expect(res.status).toBe(200);
			expect(await res.text()).toBe(`Ignored action: ${action}`);
			expect(motion.calls).toHaveLength(0);
			expect(await rows("repo_project_map")).toHaveLength(0);
			expect(await rows("issue_task_map")).toHaveLength(0);
			expect(await rows("motion_workspace")).toHaveLength(0);
		});
	}

	it("creates the task with a status on an edited event for an issue that is not mapped yet (#31)", async () => {
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("edited", { state: "closed" }));

		expect(res.status).toBe(200);
		expect(motion.find("PATCH", "")).toHaveLength(0);
		const creates = motion.find("POST", "tasks");
		expect(creates).toHaveLength(1);
		expect(creates[0].body).toEqual({
			name: "Found a bug",
			description: `${ISSUE_URL}\n\nSteps to reproduce`,
			status: RESOLVED_STATUS,
			projectId: "proj_1",
			workspaceId: WORKSPACE_ID,
		});
		const tasks = await rows("issue_task_map");
		expect(tasks).toHaveLength(1);
		expect(tasks[0]).toMatchObject({ github_issue_id: "1001.0", motion_task_id: "task_1" });
	});

	it("PATCHes the existing task with status and project on an opened event for a mapped issue", async () => {
		await seedOpenedIssue();
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("opened"));

		expect(res.status).toBe(200);
		const [patch] = motion.find("PATCH", "tasks/task_1");
		expect(patch.body).toMatchObject({ status: DEFAULT_STATUS, projectId: "proj_1" });
		expect(motion.find("POST", "")).toHaveLength(0);
	});

	it("returns 400 when the action is missing (#31)", async () => {
		const motion = mockMotion();
		const { action, ...payload } = issuePayload("opened");

		const res = await sendIssueEvent(payload);

		expect(res.status).toBe(400);
		expect(motion.calls).toHaveLength(0);
		expect(await rows("repo_project_map")).toHaveLength(0);
	});

	it("returns 400 when the action is not a string (#31)", async () => {
		const motion = mockMotion();

		const res = await sendIssueEvent({ ...issuePayload("opened"), action: 7 });

		expect(res.status).toBe(400);
		expect(motion.calls).toHaveLength(0);
	});
});

describe("project missing in Motion", () => {
	it("creates a new project and updates the repo mapping when Motion returns 404", async () => {
		await seedOpenedIssue();
		const motion = mockMotion({
			"GET projects/*": () => new Response("not found", { status: 404 }),
			"POST projects": () => json({ id: "proj_new", name: REPO.name, workspaceId: WORKSPACE_ID }),
		});

		// edited leaves projectId alone, so use reopened, which sends it.
		const res = await sendIssueEvent(issuePayload("reopened"));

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

describe("task description", () => {
	const URL = "https://github.com/octocat/hello-world/issues/1";

	async function createdDescription(payload: ReturnType<typeof issuePayload>) {
		const motion = mockMotion();
		const res = await sendIssueEvent(payload);
		expect(res.status).toBe(200);
		const creates = motion.find("POST", "tasks");
		expect(creates).toHaveLength(1);
		return creates[0].body.description;
	}

	it("does not put the text \"null\" in the description when the issue body is null (#32)", async () => {
		const description = await createdDescription(issuePayload("opened", { body: null }));
		expect(description).not.toContain("null");
		expect(description).toBe(URL);
	});

	it("uses only the issue URL when the body is missing (#32)", async () => {
		const payload = issuePayload("opened");
		delete (payload.issue as { body?: unknown }).body;
		expect(await createdDescription(payload)).toBe(URL);
	});

	it("uses only the issue URL when the body is empty (#32)", async () => {
		expect(await createdDescription(issuePayload("opened", { body: "" }))).toBe(URL);
	});

	it("appends a non-empty body after a blank line", async () => {
		expect(await createdDescription(issuePayload("opened", { body: "Steps to reproduce" }))).toBe(`${URL}\n\nSteps to reproduce`);
	});
});

// #29: migration 0002 repairs rows written before the fix. The setup file has
// already applied every migration to the empty database, so this runs the
// 0002 statements again after seeding.
describe("migration 0002 (issue_task_map.github_repo_id repair)", () => {
	async function runMigration0002() {
		const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0002_"));
		expect(migration).toBeDefined();
		if (!migration) throw new Error("Migration 0002 not found");
		for (const query of migration.queries) {
			await env.DB.prepare(query).run();
		}
	}

	async function seed() {
		const insertRepo = env.DB.prepare(
			"INSERT INTO repo_project_map (github_repo_id, github_repo_name, github_repo_full_name, motion_project_id, github_user_id) VALUES (?, ?, ?, ?, ?)"
		);
		const insertTask = env.DB.prepare(
			"INSERT INTO issue_task_map (github_issue_id, github_user_id, motion_task_id, github_repo_id) VALUES (?, ?, ?, ?)"
		);
		// Bind GitHub IDs as numbers, as the Worker does.
		await env.DB.batch([
			insertRepo.bind(REPO.id, REPO.name, REPO.full_name, "proj_1", SENDER),
			insertRepo.bind(2002, "other", "octocat/other", "proj_2", SENDER),
			// Written before the fix: holds the Motion project ID.
			insertTask.bind(1001, SENDER, "task_1", "proj_1"),
			// Already correct.
			insertTask.bind(1002, SENDER, "task_2", 2002),
			// No repo mapping has this project.
			insertTask.bind(1003, SENDER, "task_3", "proj_unknown"),
			// Same project ID, but no repo mapping for this user.
			insertTask.bind(1004, "someone-else", "task_4", "proj_1"),
		]);
	}

	it("replaces the Motion project ID with the GitHub repo ID and leaves other rows alone", async () => {
		await seed();
		const reposBefore = await rows("repo_project_map");

		await runMigration0002();

		const tasks = await env.DB.prepare("SELECT github_issue_id, github_user_id, github_repo_id FROM issue_task_map ORDER BY github_issue_id").all();
		expect(tasks.results).toEqual([
			{ github_issue_id: "1001.0", github_user_id: SENDER, github_repo_id: `${REPO.id}.0` },
			{ github_issue_id: "1002.0", github_user_id: SENDER, github_repo_id: "2002.0" },
			{ github_issue_id: "1003.0", github_user_id: SENDER, github_repo_id: "proj_unknown" },
			{ github_issue_id: "1004.0", github_user_id: "someone-else", github_repo_id: "proj_1" },
		]);
		expect(await rows("repo_project_map")).toEqual(reposBefore);
	});

	it("changes nothing when run a second time", async () => {
		await seed();
		await runMigration0002();
		const tasksAfterFirst = await rows("issue_task_map");

		await runMigration0002();

		expect(await rows("issue_task_map")).toEqual(tasksAfterFirst);
	});

	it("leaves a repaired row matching what the Worker looks up and writes", async () => {
		await seed();
		await runMigration0002();
		const [mapping] = (await rows("repo_project_map")).filter((r) => r.motion_project_id === "proj_1");
		const fixed = await env.DB.prepare("SELECT github_repo_id FROM issue_task_map WHERE github_issue_id = ?").bind(1001).first();
		expect(fixed?.github_repo_id).toBe(mapping.github_repo_id);
	});
});

// #28: GitHub can deliver several events for the same new issue, or the first
// issues of a new repo, within milliseconds. Each request claims the mapping row
// in D1 before calling Motion, so only one of them creates the Motion object.
describe("concurrent deliveries (#28)", () => {
	const STALE_MS = 10 * 60 * 1000;

	// A promise that a test resolves by hand.
	function deferred() {
		let resolve!: () => void;
		const promise = new Promise<void>((r) => (resolve = r));
		return { promise, resolve };
	}

	// Holds a Motion route open until `gate` is released. The gate opens when a
	// second request reaches the route (no claim stopped it), when a request that
	// lost a claim starts waiting for the winner, or when any request responds.
	// A request that lost a claim waits until some request has responded, which
	// is the winner, so the outcome does not depend on timing.
	function holdRoute(route: string, respond: (call: RecordedCall, n: number) => Response) {
		const gate = deferred();
		const firstArrival = deferred();
		const anyDone = deferred();
		let arrivals = 0;
		claimWait.wait = async () => {
			gate.resolve();
			await anyDone.promise;
		};
		const handler = async (call: RecordedCall) => {
			const n = ++arrivals;
			if (n === 1) firstArrival.resolve();
			if (n === 2) gate.resolve();
			await gate.promise;
			return respond(call, n);
		};
		const send = (payload: unknown) =>
			sendIssueEvent(payload).then((res) => {
				gate.resolve();
				anyDone.resolve();
				return res;
			});
		return { route, handler, firstArrival, send };
	}

	// Sends `first`, and once it is inside the given Motion create call (holding
	// the claim), sends `second` for the same issue or repo.
	async function race(route: "POST tasks" | "POST projects", first: unknown, second: unknown) {
		const held = holdRoute(route, (call, n) =>
			route === "POST tasks"
				? json({ id: `task_${n}` })
				: json({ id: `proj_${n}`, name: call.body.name, workspaceId: WORKSPACE_ID })
		);
		const motion = mockMotion({ [route]: held.handler });
		const firstResponse = held.send(first);
		await held.firstArrival.promise;
		const responses = await Promise.all([firstResponse, held.send(second)]);
		return { motion, statuses: responses.map((r) => r.status) };
	}

	async function seedRepoAndWorkspace() {
		await env.DB.prepare(
			"INSERT INTO repo_project_map (github_repo_id, github_repo_name, github_repo_full_name, motion_project_id, github_user_id) VALUES (?, ?, ?, ?, ?)"
		)
			.bind(REPO.id, REPO.name, REPO.full_name, "proj_1", SENDER)
			.run();
		await insertWorkspaceData(env.DB, WORKSPACE_ID, DEFAULT_STATUS, RESOLVED_STATUS);
	}

	async function seedTaskPlaceholder(claimedAt: number) {
		await env.DB.prepare(
			"INSERT INTO issue_task_map (github_issue_id, github_user_id, motion_task_id, github_repo_id, claimed_at) VALUES (?, ?, NULL, ?, ?)"
		)
			.bind(1001, SENDER, REPO.id, claimedAt)
			.run();
	}

	async function seedProjectPlaceholder(claimedAt: number) {
		await env.DB.prepare(
			"INSERT INTO repo_project_map (github_repo_id, github_repo_name, github_repo_full_name, motion_project_id, github_user_id, claimed_at) VALUES (?, ?, ?, NULL, ?, ?)"
		)
			.bind(REPO.id, REPO.name, REPO.full_name, SENDER, claimedAt)
			.run();
	}

	it("creates one Motion task for opened and closed arriving together, and the task ends closed", async () => {
		await seedRepoAndWorkspace();

		const { motion, statuses } = await race("POST tasks", issuePayload("opened"), issuePayload("closed", { state: "closed" }));

		expect(statuses).toEqual([200, 200]);
		const creates = motion.find("POST", "tasks");
		expect(creates).toHaveLength(1);
		expect(creates[0].body.status).toBe(DEFAULT_STATUS);
		const patches = motion.find("PATCH", "tasks/");
		expect(patches.map((c) => c.path)).toEqual(["tasks/task_1"]);
		expect(patches[0].body.status).toBe(RESOLVED_STATUS);
		const tasks = await rows("issue_task_map");
		expect(tasks).toHaveLength(1);
		expect(tasks[0]).toMatchObject({ github_issue_id: "1001.0", github_user_id: SENDER, motion_task_id: "task_1", claimed_at: null });
	});

	it("creates one Motion project and both tasks for the first two issues in a new repo", async () => {
		const { motion, statuses } = await race(
			"POST projects",
			issuePayload("opened", { id: 1001, number: 1 }),
			issuePayload("opened", { id: 1002, number: 2 })
		);

		expect(statuses).toEqual([200, 200]);
		expect(motion.find("POST", "projects")).toHaveLength(1);
		const creates = motion.find("POST", "tasks");
		expect(creates).toHaveLength(2);
		expect(creates.map((c) => c.body.projectId)).toEqual(["proj_1", "proj_1"]);
		const repos = await rows("repo_project_map");
		expect(repos).toHaveLength(1);
		expect(repos[0]).toMatchObject({ motion_project_id: "proj_1", claimed_at: null });
		const tasks = await env.DB.prepare("SELECT github_issue_id, motion_task_id FROM issue_task_map ORDER BY github_issue_id").all();
		expect(tasks.results.map((t) => t.github_issue_id)).toEqual(["1001.0", "1002.0"]);
	});

	it("returns 202 to a waiting loser and leaves no claim when the winner's task create fails", async () => {
		await seedRepoAndWorkspace();
		const held = holdRoute("POST tasks", () => new Response("boom", { status: 500 }));
		const motion = mockMotion({ [held.route]: held.handler });

		const winner = held.send(issuePayload("opened"));
		await held.firstArrival.promise;
		// The loser loses the claim, starts polling (which opens the gate), and
		// polls until the winner has responded.
		const loser = held.send(issuePayload("closed", { state: "closed" }));
		const [winnerRes, loserRes] = await Promise.all([winner, loser]);

		expect(winnerRes.status).toBe(500);
		expect(loserRes.status).toBe(202);
		expect(motion.find("POST", "tasks")).toHaveLength(1);
		expect(motion.find("PATCH", "")).toHaveLength(0);
		expect(await rows("issue_task_map")).toHaveLength(0);
		vi.restoreAllMocks();

		const next = mockMotion();
		expect((await sendIssueEvent(issuePayload("edited"))).status).toBe(200);
		expect(next.find("POST", "tasks")).toHaveLength(1);
		const tasks = await rows("issue_task_map");
		expect(tasks).toHaveLength(1);
		expect(tasks[0]).toMatchObject({ motion_task_id: "task_1", claimed_at: null });
	});

	it("creates one replacement task when two events both find the mapped task deleted in Motion", async () => {
		await seedOpenedIssue();
		// Both requests are held at the PATCH that returns 404, so both have read
		// the old task ID before either one claims the mapping again.
		const held = holdRoute("PATCH tasks/task_1", () => new Response("not found", { status: 404 }));
		const motion = mockMotion({
			[held.route]: held.handler,
			"POST tasks": () => json({ id: "task_new" }),
		});

		const responses = await Promise.all([
			held.send(issuePayload("edited", { title: "First edit" })),
			held.send(issuePayload("edited", { title: "Second edit" })),
		]);

		expect(responses.map((r) => r.status)).toEqual([200, 200]);
		expect(motion.find("POST", "tasks")).toHaveLength(1);
		expect(motion.find("PATCH", "tasks/task_new")).toHaveLength(1);
		const tasks = await rows("issue_task_map");
		expect(tasks).toHaveLength(1);
		expect(tasks[0]).toMatchObject({ motion_task_id: "task_new", claimed_at: null });
	});

	it("creates one replacement project when two events both find the mapped project deleted in Motion", async () => {
		await seedOpenedIssue();
		const held = holdRoute("GET projects/proj_1", () => new Response("not found", { status: 404 }));
		const motion = mockMotion({
			[held.route]: held.handler,
			"POST projects": () => json({ id: "proj_new", name: REPO.name, workspaceId: WORKSPACE_ID }),
		});

		const responses = await Promise.all([
			held.send(issuePayload("reopened")),
			held.send(issuePayload("reopened")),
		]);

		expect(responses.map((r) => r.status)).toEqual([200, 200]);
		expect(motion.find("POST", "projects")).toHaveLength(1);
		const patches = motion.find("PATCH", "tasks/task_1");
		expect(patches).toHaveLength(2);
		expect(patches.map((c) => c.body.projectId)).toEqual(["proj_new", "proj_new"]);
		const repos = await rows("repo_project_map");
		expect(repos).toHaveLength(1);
		expect(repos[0]).toMatchObject({ motion_project_id: "proj_new", claimed_at: null });
	});

	it("returns 202 without calling Motion while another request is creating the task", async () => {
		await seedRepoAndWorkspace();
		await seedTaskPlaceholder(Date.now() - 1000);
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("edited"));

		expect(res.status).toBe(202);
		expect(motion.find("POST", "")).toHaveLength(0);
		expect(motion.find("PATCH", "")).toHaveLength(0);
		const [task] = await rows("issue_task_map");
		expect(task.motion_task_id).toBeNull();
	});

	it("returns 202 without creating a project or task while another request is creating the project", async () => {
		await seedProjectPlaceholder(Date.now() - 1000);
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("opened"));

		expect(res.status).toBe(202);
		expect(motion.calls).toHaveLength(0);
		expect(await rows("issue_task_map")).toHaveLength(0);
	});

	it("takes over a stale task claim and creates the task", async () => {
		await seedRepoAndWorkspace();
		await seedTaskPlaceholder(Date.now() - STALE_MS);
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("opened"));

		expect(res.status).toBe(200);
		expect(motion.find("POST", "tasks")).toHaveLength(1);
		const tasks = await rows("issue_task_map");
		expect(tasks).toHaveLength(1);
		expect(tasks[0]).toMatchObject({ motion_task_id: "task_1", claimed_at: null });
	});

	it("takes over a stale project claim and creates the project", async () => {
		await seedProjectPlaceholder(Date.now() - STALE_MS);
		const motion = mockMotion();

		const res = await sendIssueEvent(issuePayload("opened"));

		expect(res.status).toBe(200);
		expect(motion.find("POST", "projects")).toHaveLength(1);
		const repos = await rows("repo_project_map");
		expect(repos).toHaveLength(1);
		expect(repos[0]).toMatchObject({ motion_project_id: "proj_1", claimed_at: null });
	});

	it("removes the task claim when Motion rejects the task, so a later event can create it", async () => {
		await seedRepoAndWorkspace();
		mockMotion({ "POST tasks": () => new Response("boom", { status: 500 }) });

		expect((await sendIssueEvent(issuePayload("opened"))).status).toBe(500);
		expect(await rows("issue_task_map")).toHaveLength(0);
		vi.restoreAllMocks();

		const motion = mockMotion();
		expect((await sendIssueEvent(issuePayload("edited"))).status).toBe(200);
		expect(motion.find("POST", "tasks")).toHaveLength(1);
	});

	it("removes the project claim when Motion rejects the project, so a later event can create it", async () => {
		mockMotion({ "POST projects": () => new Response("boom", { status: 500 }) });

		expect((await sendIssueEvent(issuePayload("opened"))).status).toBe(500);
		expect(await rows("repo_project_map")).toHaveLength(0);
		expect(await rows("issue_task_map")).toHaveLength(0);
		vi.restoreAllMocks();

		const motion = mockMotion();
		expect((await sendIssueEvent(issuePayload("opened"))).status).toBe(200);
		expect(motion.find("POST", "projects")).toHaveLength(1);
		expect(motion.find("POST", "tasks")).toHaveLength(1);
	});
});
