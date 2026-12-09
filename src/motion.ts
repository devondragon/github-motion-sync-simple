// Motion REST API client. Each function takes the API key and plain arguments
// and returns data. Nothing here reads or writes D1; callers decide what to do
// with the results, including what to do when Motion reports "not found".

import { errorMessage, errorStack } from './errors';

export interface MotionTaskInput {
	name: string;
	description: string;
	status: string;
	projectId: string;
	workspaceId: string;
}

// Fields sent when updating a task. Motion's PATCH body omits workspaceId, and
// fields left out of the patch are not changed.
export type MotionTaskPatch = Pick<MotionTaskInput, "name" | "description"> &
	Partial<Pick<MotionTaskInput, "status" | "projectId">>;

export interface MotionProject {
	id: string;
	name: string;
	workspaceId: string;
}

export interface WorkspaceStatuses {
	defaultStatus: string;
	resolveStatus: string;
}

interface StatusResponse {
	name: string;
	isDefaultStatus: boolean;
	isResolvedStatus: boolean;
}

const motionApiEndpoint = "https://api.usemotion.com/v1/";

// Each Motion request is aborted after this long, so a hung call fails the event
// instead of holding a create claim open (#28).
const MOTION_TIMEOUT_MS = 8000;

function getHeaders(apiKey: string): HeadersInit {
	return {
		"X-API-Key": apiKey,
		"Content-Type": "application/json",
	};
}

// Returns the project, or null when Motion responds 404.
export async function getProject(apiKey: string, projectId: string): Promise<MotionProject | null> {
	try {
		const response = await fetch(`${motionApiEndpoint}projects/${projectId}`, {
			method: "GET",
			headers: getHeaders(apiKey),
			signal: AbortSignal.timeout(MOTION_TIMEOUT_MS),
		});

		if (!response.ok) {
			const errorText = await response.text();
			if (response.status === 404) {
				console.warn(`Motion project with ID ${projectId} not found.`);
				return null;
			}
			console.error(`Failed to fetch Motion project. Status: ${response.status}, Response: ${errorText}`);
			throw new Error("Failed to fetch Motion project");
		}

		return response.json() as Promise<MotionProject>;
	} catch (error) {
		console.error("Error in getProject:", errorMessage(error), errorStack(error));
		throw error;
	}
}

// Creates a project and returns its ID.
export async function createProject(apiKey: string, name: string, workspaceId: string): Promise<string> {
	try {
		const response = await fetch(`${motionApiEndpoint}projects`, {
			method: "POST",
			headers: getHeaders(apiKey),
			signal: AbortSignal.timeout(MOTION_TIMEOUT_MS),
			body: JSON.stringify({ name, workspaceId }),
		});

		if (!response.ok) {
			const errorText = await response.text();
			console.error(`Failed to create Motion project. Status: ${response.status}, Response: ${errorText}`);
			throw new Error("Failed to create Motion project");
		}

		const data = (await response.json()) as MotionProject;
		console.log(`Created Motion project with ID: ${data.id}`);
		return data.id;
	} catch (error) {
		console.error("Error in createProject:", error);
		throw error;
	}
}

// Creates a task and returns its ID.
export async function createTask(apiKey: string, task: MotionTaskInput): Promise<string> {
	try {
		const response = await fetch(`${motionApiEndpoint}tasks`, {
			method: "POST",
			headers: getHeaders(apiKey),
			signal: AbortSignal.timeout(MOTION_TIMEOUT_MS),
			body: JSON.stringify(task),
		});

		if (!response.ok) {
			const errorText = await response.text();
			console.error(`Failed to create Motion task. Status: ${response.status}, Response: ${errorText}`);
			throw new Error("Failed to create Motion task");
		}

		const responseData = (await response.json()) as { id: string };
		return responseData.id;
	} catch (error) {
		console.error("Error in createTask:", errorMessage(error), errorStack(error));
		throw error;
	}
}

// Updates a task. Returns true when updated, false when Motion responds 404.
export async function updateTask(apiKey: string, taskId: string, patch: MotionTaskPatch): Promise<boolean> {
	try {
		const response = await fetch(`${motionApiEndpoint}tasks/${taskId}`, {
			method: "PATCH",
			headers: getHeaders(apiKey),
			signal: AbortSignal.timeout(MOTION_TIMEOUT_MS),
			body: JSON.stringify(patch),
		});

		if (!response.ok) {
			const errorText = await response.text();
			console.error(`Failed to update Motion task. Status: ${response.status}, Response: ${errorText}`);
			if (response.status === 404) {
				console.warn(`Motion task with ID ${taskId} not found.`);
				return false;
			}
			throw new Error(`Failed to update Motion task with ID ${taskId}`);
		}

		console.log(`Successfully updated Motion task with ID ${taskId}`);
		return true;
	} catch (error) {
		console.error("Error in updateTask:", errorMessage(error), errorStack(error));
		throw error;
	}
}

// Returns the names of the workspace's default and resolved statuses.
export async function fetchWorkspaceStatuses(apiKey: string, workspaceId: string): Promise<WorkspaceStatuses> {
	try {
		const response = await fetch(`${motionApiEndpoint}statuses?workspaceId=${workspaceId}`, {
			method: "GET",
			headers: getHeaders(apiKey),
			signal: AbortSignal.timeout(MOTION_TIMEOUT_MS),
		});

		if (!response.ok) {
			const errorText = await response.text();
			console.error(`Failed to fetch statuses for workspace ID: ${workspaceId}. Response: ${errorText}`);
			throw new Error("Failed to fetch workspace statuses");
		}

		const statuses: StatusResponse[] = await response.json();
		const defaultStatus = statuses.find(status => status.isDefaultStatus)?.name;
		const resolveStatus = statuses.find(status => status.isResolvedStatus)?.name;

		if (!defaultStatus || !resolveStatus) {
			throw new Error(`Unable to determine default or resolved status for workspace ID: ${workspaceId}`);
		}

		console.log(`Fetched statuses for workspace ID: ${workspaceId}. Default: ${defaultStatus}, Resolved: ${resolveStatus}`);
		return { defaultStatus, resolveStatus };
	} catch (error) {
		console.error(`Error fetching workspace statuses for workspace ID: ${workspaceId}`, error);
		throw error;
	}
}
