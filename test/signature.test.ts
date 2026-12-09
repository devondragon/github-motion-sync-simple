import { afterEach, describe, expect, it, vi } from "vitest";
import { callWorker, issuePayload, mockMotion, sign, webhookRequest, SENDER } from "./helpers";

const pingPayload = (login: string | null = SENDER) => ({
	zen: "Keep it logically awesome.",
	hook_id: 1,
	sender: login === null ? undefined : { login },
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("webhook signature verification", () => {
	it("rejects a request with no signature header with 401", async () => {
		const res = await callWorker(await webhookRequest(pingPayload(), { event: "ping", signature: null }));
		expect(res.status).toBe(401);
	});

	it("rejects a signature made with the wrong secret with 401", async () => {
		const body = JSON.stringify(pingPayload());
		const signature = await sign(body, "some-other-secret");
		const res = await callWorker(await webhookRequest(body, { event: "ping", signature }));
		expect(res.status).toBe(401);
	});

	it("rejects a signature without the sha256= prefix with 401", async () => {
		const body = JSON.stringify(pingPayload());
		const signature = (await sign(body)).replace("sha256=", "sha1=");
		const res = await callWorker(await webhookRequest(body, { event: "ping", signature }));
		expect(res.status).toBe(401);
	});

	it("rejects a signature that is not hex with 401", async () => {
		const res = await callWorker(await webhookRequest(pingPayload(), { event: "ping", signature: "sha256=zz" }));
		expect(res.status).toBe(401);
	});

	it("rejects a body changed after signing with 401", async () => {
		const signature = await sign(JSON.stringify(pingPayload()));
		const tampered = JSON.stringify(pingPayload("mallory"));
		const res = await callWorker(await webhookRequest(tampered, { event: "ping", signature }));
		expect(res.status).toBe(401);
	});

	it("returns 500 when GITHUB_WEBHOOK_SECRET is not configured", async () => {
		const res = await callWorker(await webhookRequest(pingPayload(), { event: "ping" }), { GITHUB_WEBHOOK_SECRET: "" });
		expect(res.status).toBe(500);
	});

	it("accepts a signed ping from the configured sender with 200 and calls no Motion API", async () => {
		const motion = mockMotion();
		const res = await callWorker(await webhookRequest(pingPayload(), { event: "ping" }));
		expect(res.status).toBe(200);
		expect(motion.calls).toHaveLength(0);
	});

	it("rejects a signed event from another sender with 400", async () => {
		const motion = mockMotion();
		const res = await callWorker(await webhookRequest(pingPayload("someone-else"), { event: "ping" }));
		expect(res.status).toBe(400);
		expect(await res.text()).toBe("Bad user");
		expect(motion.calls).toHaveLength(0);
	});

	it("rejects a signed event with no sender with 400", async () => {
		const res = await callWorker(await webhookRequest(pingPayload(null), { event: "ping" }));
		expect(res.status).toBe(400);
		expect(await res.text()).toBe("Sender not found");
	});

	it("rejects non-POST requests with 400", async () => {
		const res = await callWorker(new Request("https://worker.example/", { method: "GET" }));
		expect(res.status).toBe(400);
	});

	it("returns 400 for a validly signed body that is not JSON (#34)", async () => {
		const motion = mockMotion();
		const body = "payload=%7B%7D";
		const res = await callWorker(await webhookRequest(body, { event: "issues" }));
		expect(res.status).toBe(400);
		expect(await res.text()).toBe("Invalid JSON");
		expect(motion.calls).toHaveLength(0);
	});
});

describe("issues payload validation (#34)", () => {
	it("rejects an issues event with no repository with 400 and calls no Motion API", async () => {
		const motion = mockMotion();
		const { repository, ...payload } = issuePayload("opened");
		const res = await callWorker(await webhookRequest(payload, { event: "issues" }));
		expect(res.status).toBe(400);
		expect(motion.calls).toHaveLength(0);
	});

	it("rejects an issues event whose issue has no id with 400 and calls no Motion API", async () => {
		const motion = mockMotion();
		const payload = issuePayload("opened");
		delete (payload.issue as { id?: number }).id;
		const res = await callWorker(await webhookRequest(payload, { event: "issues" }));
		expect(res.status).toBe(400);
		expect(motion.calls).toHaveLength(0);
	});

	it("rejects an issues event whose issue is not an object with 400", async () => {
		const motion = mockMotion();
		const payload = { ...issuePayload("opened"), issue: "not-an-object" };
		const res = await callWorker(await webhookRequest(payload, { event: "issues" }));
		expect(res.status).toBe(400);
		expect(motion.calls).toHaveLength(0);
	});
});
