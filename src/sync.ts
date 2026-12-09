// Orchestration: combines the Motion API client (motion.ts) and D1 access
// (database.ts) to keep GitHub issues and Motion tasks in sync.

import { Env } from './env';
import * as db from './database';
import * as motion from './motion';

interface Issue {
	title: string;
	body: string;
	state: string;
	id: string;
	html_url: string;
}

// Returns the Motion project ID for a repo, creating the project and the
// repo_project_map row when there is none, or replacing the project when Motion
// no longer has it.
export async function getOrCreateProjectMapping(
	env: Env,
	repoId: string,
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
				const newProjectId = await createProject(env, repoId, repoName, workspaceId, motionApiKey);
				console.log(`Successfully created new Motion project with ID: ${newProjectId} for repoId: ${repoId}`);
				await db.updateProjectMapping(env.DB, repoId, githubUserId, newProjectId);
				return newProjectId;
			}
			return mapping.motionProjectId;
		} else {
			console.log(`No existing project mapping found for repoId: ${repoId}. Creating new project in Motion.`);
			const projectId = await createProject(env, repoId, repoName, workspaceId, motionApiKey);
			console.log(`Successfully created Motion project with ID: ${projectId} for repoId: ${repoId}`);
			await db.insertProjectMapping(env.DB, repoId, repoName, repoFullName, projectId, githubUserId);
			return projectId;
		}
	} catch (error) {
		console.error(`Error handling project mapping for repoId: ${repoId}, workspaceId: ${workspaceId}`, error);
		throw new Error("Failed to get or create project mapping");
	}
}

// Caches the workspace's statuses in D1 if they are not cached yet, then
// creates the Motion project. Statuses are only cached on this path (see #30).
async function createProject(
	env: Env,
	repoId: string,
	repoName: string,
	workspaceId: string,
	motionApiKey: string
): Promise<string> {
	try {
		const workspaceData = await db.getWorkspaceData(env.DB, workspaceId);

		if (!workspaceData) {
			console.log(`Fetching statuses for workspace ID: ${workspaceId}`);
			const { defaultStatus, resolveStatus } = await motion.fetchWorkspaceStatuses(motionApiKey, workspaceId);
			await db.insertWorkspaceData(env.DB, workspaceId, defaultStatus, resolveStatus);
		}

		console.log(`Creating Motion project for repoId: ${repoId} in workspace ID: ${workspaceId}`);
		return await motion.createProject(motionApiKey, repoName, workspaceId);
	} catch (error) {
		console.error("Error in createProject:", error);
		throw error;
	}
}

// Creates or updates the Motion task for an issue.
export async function syncIssueToMotion(
	env: Env,
	issue: Issue,
	projectId: string,
	workspaceId: string,
	motionApiKey: string,
	githubUserId: string
): Promise<void> {
	try {
		const workspaceData = await db.getWorkspaceData(env.DB, workspaceId);
		const defaultStatus = workspaceData.defaultStatus;
		const resolvedStatus = workspaceData.resolveStatus;

		const taskData: motion.MotionTaskInput = {
			name: issue.title,
			description: `${issue.html_url}\n\n${issue.body}`,
			status: issue.state === "closed" ? resolvedStatus : defaultStatus,
			projectId,
			workspaceId,
		};

		const motionTaskId = await db.getMotionTaskId(env.DB, issue.id);

		if (motionTaskId) {
			await updateTask(env, issue, motionTaskId, taskData, motionApiKey, githubUserId);
		} else {
			await createTask(env, issue, taskData, motionApiKey, githubUserId);
		}
	} catch (error) {
		console.error("Error in syncIssueToMotion:", error.message, error.stack);
		throw error;
	}
}

async function createTask(
	env: Env,
	issue: Issue,
	taskData: motion.MotionTaskInput,
	motionApiKey: string,
	githubUserId: string
): Promise<void> {
	const motionTaskId = await motion.createTask(motionApiKey, taskData);
	// Known bug #29: passes the Motion project ID as the GitHub repo ID.
	await db.saveTaskMapping(env.DB, issue.id, githubUserId, motionTaskId, taskData.projectId);
}

// PATCHes the task; if Motion no longer has it, creates a new one instead.
async function updateTask(
	env: Env,
	issue: Issue,
	motionTaskId: string,
	taskData: motion.MotionTaskInput,
	motionApiKey: string,
	githubUserId: string
): Promise<void> {
	const { workspaceId, ...taskDataForPatch } = taskData;
	const updated = await motion.updateTask(motionApiKey, motionTaskId, taskDataForPatch);
	if (!updated) {
		console.warn(`Motion task with ID ${motionTaskId} not found. Attempting to create a new task instead.`);
		// Known bug #27: saveTaskMapping is a plain INSERT, so this conflicts with
		// the existing issue_task_map row.
		await createTask(env, issue, taskData, motionApiKey, githubUserId);
	}
}
