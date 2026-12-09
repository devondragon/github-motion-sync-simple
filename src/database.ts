// D1 access for the three mapping tables. Nothing here calls the Motion API.
//
// GitHub IDs arrive from the webhook payload as JS numbers and are bound as-is.
// D1 stores them as REAL in the TEXT columns ("1296269.0"), and lookups bind the
// same numbers, so they match. Converting them to strings here would stop
// lookups from matching rows that already exist.

// A GitHub repo or issue ID as it arrives in the webhook payload.
export type GitHubId = number;

export interface ProjectMapping {
	motionProjectId: string;
}

// Returns the repo's mapping row, or null if there is none.
export async function getProjectMapping(db: D1Database, githubRepoId: GitHubId): Promise<ProjectMapping | null> {
	try {
		const result = await db.prepare("SELECT motion_project_id FROM repo_project_map WHERE github_repo_id = ?")
			.bind(githubRepoId)
			.first();

		if (!result) return null;
		return { motionProjectId: result.motion_project_id as string };
	} catch (error) {
		console.error(`Error fetching project mapping for GitHub repo ID: ${githubRepoId}`, error);
		throw new Error("Failed to fetch project mapping");
	}
}

export async function insertProjectMapping(
	db: D1Database,
	githubRepoId: GitHubId,
	githubRepoName: string,
	githubRepoFullName: string,
	motionProjectId: string,
	githubUserId: string
): Promise<void> {
	try {
		await db.prepare("INSERT INTO repo_project_map (github_repo_id, github_repo_name, github_repo_full_name, motion_project_id, github_user_id) VALUES (?, ?, ?, ?, ?)")
			.bind(githubRepoId, githubRepoName, githubRepoFullName, motionProjectId, githubUserId)
			.run();
		console.log(`Inserted new project mapping into database for repoId: ${githubRepoId} with projectId: ${motionProjectId}`);
	} catch (error) {
		console.error(`Error inserting project mapping for GitHub repo ID: ${githubRepoId}`, error);
		throw new Error("Failed to insert project mapping");
	}
}

export async function updateProjectMapping(
	db: D1Database,
	githubRepoId: GitHubId,
	githubUserId: string,
	motionProjectId: string
): Promise<void> {
	try {
		await db.prepare("UPDATE repo_project_map SET motion_project_id = ? WHERE github_repo_id = ? AND github_user_id = ?")
			.bind(motionProjectId, githubRepoId, githubUserId)
			.run();
		console.log(`Updated project mapping in database for repoId: ${githubRepoId} with new projectId: ${motionProjectId}`);
	} catch (error) {
		console.error(`Error updating project mapping for GitHub repo ID: ${githubRepoId}`, error);
		throw new Error("Failed to update project mapping");
	}
}

export async function getMotionTaskId(db: D1Database, githubIssueId: GitHubId): Promise<string | null> {
	try {
		const result = await db.prepare("SELECT motion_task_id FROM issue_task_map WHERE github_issue_id = ?")
			.bind(githubIssueId)
			.first();

		if (result) {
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

export async function saveTaskMapping(db: D1Database, githubIssueId: GitHubId, githubUserId: string, motionTaskId: string, githubRepoId: GitHubId): Promise<void> {
	try {
		console.log(`Saving task mapping for GitHub issue ID: ${githubIssueId}, GitHub user ID: ${githubUserId}, Motion task ID: ${motionTaskId}, GitHub repo ID: ${githubRepoId}`);
		// Upsert: after a 404 on the mapped task, the row for this issue and user
		// already exists and must be repointed at the new task (#27).
		await db.prepare(`
			INSERT INTO issue_task_map (github_issue_id, github_user_id, motion_task_id, github_repo_id)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(github_issue_id, github_user_id) DO UPDATE SET
				motion_task_id = excluded.motion_task_id,
				github_repo_id = excluded.github_repo_id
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
