// D1 access for the three mapping tables. Nothing here calls the Motion API.
//
// GitHub IDs arrive from the webhook payload as JS numbers and are bound as-is.
// D1 stores them as REAL in the TEXT columns ("1296269.0"), and lookups bind the
// same numbers, so they match. Converting them to strings here would stop
// lookups from matching rows that already exist.

// A GitHub repo or issue ID as it arrives in the webhook payload.
export type GitHubId = number;

// Claims (#28): before creating a Motion task or project, a request inserts the
// mapping row with a NULL Motion ID and claimed_at set to the current time in
// milliseconds. The insert is a single statement, so of two concurrent requests
// only one changes a row (meta.changes === 1) and creates the Motion object; the
// other sees the placeholder and does not. A claim older than CLAIM_STALE_MS
// belongs to a request that died before finishing, and the next request takes
// it over. Lookups treat a placeholder as "not mapped yet".
export const CLAIM_STALE_MS = 5 * 60 * 1000;

export interface ProjectMapping {
	motionProjectId: string;
}

// Returns the repo's mapping, or null if there is none or it is only a claim.
export async function getProjectMapping(db: D1Database, githubRepoId: GitHubId): Promise<ProjectMapping | null> {
	try {
		const result = await db.prepare("SELECT motion_project_id FROM repo_project_map WHERE github_repo_id = ?")
			.bind(githubRepoId)
			.first();

		if (!result || !result.motion_project_id) return null;
		return { motionProjectId: result.motion_project_id as string };
	} catch (error) {
		console.error(`Error fetching project mapping for GitHub repo ID: ${githubRepoId}`, error);
		throw new Error("Failed to fetch project mapping");
	}
}

// Claims the repo's mapping row so this request can create the Motion project.
// Returns the claim time when this request holds the claim, or null when the
// repo is already mapped or another request holds a claim that is not stale.
export async function claimProject(
	db: D1Database,
	githubRepoId: GitHubId,
	githubRepoName: string,
	githubRepoFullName: string,
	githubUserId: string
): Promise<number | null> {
	const now = Date.now();
	try {
		const result = await db.prepare(`
			INSERT INTO repo_project_map (github_repo_id, github_repo_name, github_repo_full_name, motion_project_id, github_user_id, claimed_at)
			VALUES (?, ?, ?, NULL, ?, ?)
			ON CONFLICT(github_repo_id, github_user_id) DO UPDATE SET claimed_at = excluded.claimed_at
			WHERE repo_project_map.motion_project_id IS NULL
				AND (repo_project_map.claimed_at IS NULL OR repo_project_map.claimed_at < ?)
		`)
			.bind(githubRepoId, githubRepoName, githubRepoFullName, githubUserId, now, now - CLAIM_STALE_MS)
			.run();
		return result.meta.changes === 1 ? now : null;
	} catch (error) {
		console.error(`Error claiming project mapping for GitHub repo ID: ${githubRepoId}`, error);
		throw new Error("Failed to claim project mapping");
	}
}

// Deletes this request's claim after the Motion project could not be created,
// so a later event can try again. Leaves a row that is mapped or claimed again.
export async function releaseProjectClaim(db: D1Database, githubRepoId: GitHubId, githubUserId: string, claimedAt: number): Promise<void> {
	await db.prepare("DELETE FROM repo_project_map WHERE github_repo_id = ? AND github_user_id = ? AND motion_project_id IS NULL AND claimed_at = ?")
		.bind(githubRepoId, githubUserId, claimedAt)
		.run();
}

// Stores the Motion project ID on the repo's mapping row and clears the claim.
// It does not check that this request still holds the claim. Losing it needs a
// takeover, which needs this request to run longer than CLAIM_STALE_MS, and the
// Motion fetch timeouts keep a request well under that.
export async function saveProjectMapping(
	db: D1Database,
	githubRepoId: GitHubId,
	githubRepoName: string,
	githubRepoFullName: string,
	motionProjectId: string,
	githubUserId: string
): Promise<void> {
	try {
		await db.prepare(`
			INSERT INTO repo_project_map (github_repo_id, github_repo_name, github_repo_full_name, motion_project_id, github_user_id, claimed_at)
			VALUES (?, ?, ?, ?, ?, NULL)
			ON CONFLICT(github_repo_id, github_user_id) DO UPDATE SET
				motion_project_id = excluded.motion_project_id,
				claimed_at = NULL
		`)
			.bind(githubRepoId, githubRepoName, githubRepoFullName, motionProjectId, githubUserId)
			.run();
		console.log(`Saved project mapping for repoId: ${githubRepoId} with projectId: ${motionProjectId}`);
	} catch (error) {
		console.error(`Error saving project mapping for GitHub repo ID: ${githubRepoId}`, error);
		throw new Error("Failed to save project mapping");
	}
}

// Turns a mapping whose Motion project was deleted back into a claim, so only
// one request creates the replacement. Returns the claim time when this request
// changed the row, or null when another request already did.
export async function reclaimProject(db: D1Database, githubRepoId: GitHubId, githubUserId: string, missingProjectId: string): Promise<number | null> {
	const now = Date.now();
	try {
		const result = await db.prepare("UPDATE repo_project_map SET motion_project_id = NULL, claimed_at = ? WHERE github_repo_id = ? AND github_user_id = ? AND motion_project_id = ?")
			.bind(now, githubRepoId, githubUserId, missingProjectId)
			.run();
		return result.meta.changes === 1 ? now : null;
	} catch (error) {
		console.error(`Error reclaiming project mapping for GitHub repo ID: ${githubRepoId}`, error);
		throw new Error("Failed to reclaim project mapping");
	}
}

// Returns the issue's Motion task ID, or null if there is no mapping or it is only a claim.
export async function getMotionTaskId(db: D1Database, githubIssueId: GitHubId): Promise<string | null> {
	try {
		const result = await db.prepare("SELECT motion_task_id FROM issue_task_map WHERE github_issue_id = ?")
			.bind(githubIssueId)
			.first();

		if (result && result.motion_task_id) {
			console.log(`Found Motion task ID: ${result.motion_task_id} for GitHub issue ID: ${githubIssueId}`);
			return result.motion_task_id as string;
		} else {
			console.warn(`No Motion task found for GitHub issue ID: ${githubIssueId}`);
			return null;
		}
	} catch (error) {
		console.error(`Error fetching Motion task ID for GitHub issue ID: ${githubIssueId}`, error);
		throw new Error("Failed to fetch Motion task ID");
	}
}

// Claims the issue's mapping row so this request can create the Motion task.
// Returns the claim time when this request holds the claim, or null when the
// issue is already mapped or another request holds a claim that is not stale.
export async function claimTask(db: D1Database, githubIssueId: GitHubId, githubUserId: string, githubRepoId: GitHubId): Promise<number | null> {
	const now = Date.now();
	try {
		const result = await db.prepare(`
			INSERT INTO issue_task_map (github_issue_id, github_user_id, motion_task_id, github_repo_id, claimed_at)
			VALUES (?, ?, NULL, ?, ?)
			ON CONFLICT(github_issue_id, github_user_id) DO UPDATE SET claimed_at = excluded.claimed_at
			WHERE issue_task_map.motion_task_id IS NULL
				AND (issue_task_map.claimed_at IS NULL OR issue_task_map.claimed_at < ?)
		`)
			.bind(githubIssueId, githubUserId, githubRepoId, now, now - CLAIM_STALE_MS)
			.run();
		return result.meta.changes === 1 ? now : null;
	} catch (error) {
		console.error(`Error claiming task mapping for GitHub issue ID: ${githubIssueId}`, error);
		throw new Error("Failed to claim task mapping");
	}
}

// Deletes this request's claim after the Motion task could not be created, so
// a later event can try again. Leaves a row that is mapped or claimed again.
export async function releaseTaskClaim(db: D1Database, githubIssueId: GitHubId, githubUserId: string, claimedAt: number): Promise<void> {
	await db.prepare("DELETE FROM issue_task_map WHERE github_issue_id = ? AND github_user_id = ? AND motion_task_id IS NULL AND claimed_at = ?")
		.bind(githubIssueId, githubUserId, claimedAt)
		.run();
}

// Turns a mapping whose Motion task was deleted back into a claim, so only one
// request creates the replacement. Returns the claim time when this request
// changed the row, or null when another request already did.
export async function reclaimTask(db: D1Database, githubIssueId: GitHubId, githubUserId: string, missingTaskId: string): Promise<number | null> {
	const now = Date.now();
	try {
		const result = await db.prepare("UPDATE issue_task_map SET motion_task_id = NULL, claimed_at = ? WHERE github_issue_id = ? AND github_user_id = ? AND motion_task_id = ?")
			.bind(now, githubIssueId, githubUserId, missingTaskId)
			.run();
		return result.meta.changes === 1 ? now : null;
	} catch (error) {
		console.error(`Error reclaiming task mapping for GitHub issue ID: ${githubIssueId}`, error);
		throw new Error("Failed to reclaim task mapping");
	}
}

// Stores the Motion task ID on the issue's mapping row and clears any claim.
// It does not check that this request still holds the claim. Losing it needs a
// takeover, which needs this request to run longer than CLAIM_STALE_MS, and the
// Motion fetch timeouts keep a request well under that.
export async function saveTaskMapping(db: D1Database, githubIssueId: GitHubId, githubUserId: string, motionTaskId: string, githubRepoId: GitHubId): Promise<void> {
	try {
		console.log(`Saving task mapping for GitHub issue ID: ${githubIssueId}, GitHub user ID: ${githubUserId}, Motion task ID: ${motionTaskId}, GitHub repo ID: ${githubRepoId}`);
		// Upsert: the row already exists as this request's claim (#28), or after a
		// 404 on the mapped task it must be repointed at the new task (#27).
		await db.prepare(`
			INSERT INTO issue_task_map (github_issue_id, github_user_id, motion_task_id, github_repo_id, claimed_at)
			VALUES (?, ?, ?, ?, NULL)
			ON CONFLICT(github_issue_id, github_user_id) DO UPDATE SET
				motion_task_id = excluded.motion_task_id,
				github_repo_id = excluded.github_repo_id,
				claimed_at = NULL
		`)
			.bind(githubIssueId, githubUserId, motionTaskId, githubRepoId)
			.run();
		console.log(`Successfully saved task mapping for GitHub issue ID: ${githubIssueId}`);
	} catch (error) {
		console.error(`Error saving task mapping for GitHub issue ID: ${githubIssueId}, GitHub owner ID: ${githubUserId}, Motion task ID: ${motionTaskId}, GitHub repo ID: ${githubRepoId}`, error);
		throw new Error("Failed to save task mapping");
	}
}

export async function getWorkspaceData(db: D1Database, workspaceId: string): Promise<{ defaultStatus: string; resolveStatus: string } | null> {
	try {
		const result = await db.prepare("SELECT default_status, resolve_status FROM motion_workspace WHERE motion_workspace_id = ?")
			.bind(workspaceId)
			.first();

		if (result) {
			console.log(`Workspace data found for workspace ID: ${workspaceId}`);
			return {
				defaultStatus: result.default_status as string,
				resolveStatus: result.resolve_status as string
			};
		} else {
			console.log(`No workspace data found for workspace ID: ${workspaceId}`);
			return null;
		}
	} catch (error) {
		console.error(`Error fetching workspace data for workspace ID: ${workspaceId}`, error);
		throw new Error("Failed to fetch workspace data");
	}
}

// Leaves an existing row alone, so two events that miss the cache at the same
// time do not fail on the primary key.
export async function insertWorkspaceData(db: D1Database, workspaceId: string, defaultStatus: string, resolveStatus: string): Promise<void> {
	try {
		await db.prepare(`
			INSERT INTO motion_workspace (motion_workspace_id, default_status, resolve_status)
			VALUES (?, ?, ?)
			ON CONFLICT(motion_workspace_id) DO NOTHING
		`)
			.bind(workspaceId, defaultStatus, resolveStatus)
			.run();

		console.log(`Inserted workspace data for workspace ID: ${workspaceId} with default status "${defaultStatus}" and resolved status "${resolveStatus}"`);
	} catch (error) {
		console.error(`Error inserting workspace data for workspace ID: ${workspaceId}`, error);
		throw new Error("Failed to insert workspace data");
	}
}
