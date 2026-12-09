// Orchestration: combines the Motion API client (motion.ts) and D1 access
// (database.ts) to keep GitHub issues and Motion tasks in sync.

import { Env } from './env';
import * as db from './database';
import * as motion from './motion';

interface Issue {
	title: string;
	// GitHub sends null for an issue without a description; a missing body is treated the same.
	body?: string | null;
	state: string;
	id: db.GitHubId;
	html_url: string;
}

// The issues webhook actions that sync to Motion. Every other action (labeled,
// assigned, deleted, transferred, ...) is ignored.
export const SYNCED_ACTIONS = ["opened", "edited", "closed", "reopened"] as const;
export type SyncedAction = (typeof SYNCED_ACTIONS)[number];

export function isSyncedAction(action: string): action is SyncedAction {
	return (SYNCED_ACTIONS as readonly string[]).includes(action);
}

// Thrown when another request holds the claim to create the Motion task or
// project this event needs (#28). The handler answers 202 and calls Motion no
// further for the event.
export class CreationInProgress extends Error {}

// Runs after a Motion create failed: drops this request's claim so a later
// event can try again. A failure here is logged, and the create error is the
// one the caller rethrows.
async function releaseClaim(release: () => Promise<void>): Promise<void> {
	try {
		await release();
	} catch (error) {
		console.error("Failed to release claim after a Motion create failed", error);
	}
}

// Returns the Motion project ID for a repo, creating the project and the
// repo_project_map row when there is none, or replacing the project when Motion
// no longer has it. Throws CreationInProgress when another request is creating
// the project.
export async function getOrCreateProjectMapping(
	env: Env,
	repoId: db.GitHubId,
	repoName: string,
	repoFullName: string,
	workspaceId: string,
	motionApiKey: string,
	githubUserId: string
): Promise<string> {
	console.log(`Starting project mapping for repoId: ${repoId}, repoName: ${repoName}, workspaceId: ${workspaceId}`);

	try {
		const mapping = await db.getProjectMapping(env.DB, repoId);

		if (mapping) {
			console.log(`Found existing project mapping for repoId: ${repoId} with projectId: ${mapping.motionProjectId}`);
			// Check to see if the project still exists in Motion
			const project = await motion.getProject(motionApiKey, mapping.motionProjectId);
			if (!project) {
				console.warn(`Motion project with ID ${mapping.motionProjectId} not found. Creating a new project instead.`);
				const newProjectId = await createProjectForRepo(env, repoId, repoName, workspaceId, motionApiKey);
				console.log(`Successfully created new Motion project with ID: ${newProjectId} for repoId: ${repoId}`);
				await db.updateProjectMapping(env.DB, repoId, githubUserId, newProjectId);
				return newProjectId;
			}
			return mapping.motionProjectId;
		} else {
			console.log(`No existing project mapping found for repoId: ${repoId}. Claiming it before creating a project in Motion.`);
			const claimedAt = await db.claimProject(env.DB, repoId, repoName, repoFullName, githubUserId);
			if (claimedAt === null) {
				// Another request mapped the repo since the lookup, or is creating the project now.
				const current = await db.getProjectMapping(env.DB, repoId);
				if (current) return current.motionProjectId;
				throw new CreationInProgress("Project creation in progress");
			}

			let projectId: string;
			try {
				projectId = await createProjectForRepo(env, repoId, repoName, workspaceId, motionApiKey);
			} catch (error) {
				await releaseClaim(() => db.releaseProjectClaim(env.DB, repoId, githubUserId, claimedAt));
				throw error;
			}
			console.log(`Successfully created Motion project with ID: ${projectId} for repoId: ${repoId}`);
			await db.saveProjectMapping(env.DB, repoId, repoName, repoFullName, projectId, githubUserId);
			return projectId;
		}
	} catch (error) {
		if (error instanceof CreationInProgress) throw error;
		console.error(`Error handling project mapping for repoId: ${repoId}, workspaceId: ${workspaceId}`, error);
		throw new Error("Failed to get or create project mapping");
	}
}

// Returns the workspace's statuses from D1, fetching them from Motion and
// caching them on a miss. Throws if Motion cannot supply them, so no row is
// written and the caller fails the event.
export async function ensureWorkspaceData(
	env: Env,
	workspaceId: string,
	motionApiKey: string
): Promise<motion.WorkspaceStatuses> {
	const cached = await db.getWorkspaceData(env.DB, workspaceId);
	if (cached) return cached;

	console.log(`Fetching statuses for workspace ID: ${workspaceId}`);
	const statuses = await motion.fetchWorkspaceStatuses(motionApiKey, workspaceId);
	await db.insertWorkspaceData(env.DB, workspaceId, statuses.defaultStatus, statuses.resolveStatus);
	return statuses;
}

// Caches the workspace's statuses if needed, then creates the Motion project
// for a repo.
async function createProjectForRepo(
	env: Env,
	repoId: db.GitHubId,
	repoName: string,
	workspaceId: string,
	motionApiKey: string
): Promise<string> {
	try {
		await ensureWorkspaceData(env, workspaceId, motionApiKey);
		console.log(`Creating Motion project for repoId: ${repoId} in workspace ID: ${workspaceId}`);
		return await motion.createProject(motionApiKey, repoName, workspaceId);
	} catch (error) {
		console.error("Error in createProjectForRepo:", error);
		throw error;
	}
}

// Creates or updates the Motion task for an issue. A new task always gets a
// status from the issue state. On a mapped task, "edited" PATCHes only the name
// and description, so a status or project the user set in Motion is kept; the
// other actions also send the status and project.
export async function syncIssueToMotion(
	env: Env,
	action: SyncedAction,
	issue: Issue,
	repoId: db.GitHubId,
	projectId: string,
	workspaceId: string,
	motionApiKey: string,
	githubUserId: string
): Promise<void> {
	try {
		const { defaultStatus, resolveStatus: resolvedStatus } = await ensureWorkspaceData(env, workspaceId, motionApiKey);

		const taskData: motion.MotionTaskInput = {
			name: issue.title,
			description: issue.body ? `${issue.html_url}\n\n${issue.body}` : issue.html_url,
			status: issue.state === "closed" ? resolvedStatus : defaultStatus,
			projectId,
			workspaceId,
		};

		const { workspaceId: _workspaceId, ...fullPatch } = taskData;
		const patch: motion.MotionTaskPatch =
			action === "edited" ? { name: taskData.name, description: taskData.description } : fullPatch;

		const motionTaskId = await db.getMotionTaskId(env.DB, issue.id);
		if (motionTaskId) {
			await updateTask(env, issue, repoId, motionTaskId, patch, taskData, motionApiKey, githubUserId);
			return;
		}

		// Claim the mapping before creating, so a concurrent event for the same
		// issue does not create a second task (#28).
		const claimedAt = await db.claimTask(env.DB, issue.id, githubUserId, repoId);
		if (claimedAt === null) {
			// Another request mapped the issue since the lookup, or is creating the task now.
			const current = await db.getMotionTaskId(env.DB, issue.id);
			if (!current) throw new CreationInProgress("Task creation in progress");
			await updateTask(env, issue, repoId, current, patch, taskData, motionApiKey, githubUserId);
			return;
		}

		let newTaskId: string;
		try {
			newTaskId = await motion.createTask(motionApiKey, taskData);
		} catch (error) {
			await releaseClaim(() => db.releaseTaskClaim(env.DB, issue.id, githubUserId, claimedAt));
			throw error;
		}
		await db.saveTaskMapping(env.DB, issue.id, githubUserId, newTaskId, repoId);
	} catch (error) {
		if (!(error instanceof CreationInProgress)) console.error("Error in syncIssueToMotion:", error.message, error.stack);
		throw error;
	}
}

async function createTask(
	env: Env,
	issue: Issue,
	repoId: db.GitHubId,
	taskData: motion.MotionTaskInput,
	motionApiKey: string,
	githubUserId: string
): Promise<void> {
	const motionTaskId = await motion.createTask(motionApiKey, taskData);
	await db.saveTaskMapping(env.DB, issue.id, githubUserId, motionTaskId, repoId);
}

// PATCHes the task; if Motion no longer has it, creates a new one from the full
// task data instead.
async function updateTask(
	env: Env,
	issue: Issue,
	repoId: db.GitHubId,
	motionTaskId: string,
	patch: motion.MotionTaskPatch,
	taskData: motion.MotionTaskInput,
	motionApiKey: string,
	githubUserId: string
): Promise<void> {
	const updated = await motion.updateTask(motionApiKey, motionTaskId, patch);
	if (!updated) {
		console.warn(`Motion task with ID ${motionTaskId} not found. Attempting to create a new task instead.`);
		// saveTaskMapping upserts, so this repoints the existing issue_task_map row.
		await createTask(env, issue, repoId, taskData, motionApiKey, githubUserId);
	}
}
