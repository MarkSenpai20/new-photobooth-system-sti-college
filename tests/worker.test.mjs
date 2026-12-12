import test from "node:test";
import assert from "node:assert/strict";

globalThis.FixedLengthStream = class {
    constructor(expectedLength) {
        let length = 0;
        const stream = new TransformStream({
            transform(chunk, controller) {
                length += chunk.byteLength;
                if (length > expectedLength) throw new RangeError("Fixed-length stream overflow.");
                controller.enqueue(chunk);
            },
            flush() {
                if (length !== expectedLength) throw new RangeError("Fixed-length stream length mismatch.");
            }
        });
        this.readable = stream.readable;
        this.writable = stream.writable;
    }
};

const { default: worker } = await import("../cloudflare/worker.js");

class MemoryR2 {
    constructor() {
        this.objects = new Map();
    }

    async put(key, value, options = {}) {
        const bytes = value instanceof ReadableStream
            ? new Uint8Array(await new Response(value).arrayBuffer())
            : new TextEncoder().encode(value);
        this.objects.set(key, { bytes, options });
        return { key, size: bytes.byteLength };
    }

    async get(key) {
        const stored = this.objects.get(key);
        if (!stored) return null;
        const bytes = stored.bytes;
        return {
            size: bytes.byteLength,
            body: new ReadableStream({
                start(controller) {
                    controller.enqueue(bytes);
                    controller.close();
                }
            }),
            async json() {
                return JSON.parse(new TextDecoder().decode(bytes));
            },
            writeHttpMetadata(headers) {
                headers.set("Content-Type", stored.options.httpMetadata?.contentType || "application/octet-stream");
            }
        };
    }

    async head(key) {
        const stored = this.objects.get(key);
        return stored ? { size: stored.bytes.byteLength, key } : null;
    }

    async list({ prefix }) {
        return {
            objects: [...this.objects.keys()]
                .filter(key => key.startsWith(prefix))
                .map(key => ({ key })),
            truncated: false
        };
    }
}

const pageOrigin = "https://mark.github.io";

function request(path, { method = "GET", body, token, origin } = {}) {
    const headers = new Headers();
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (token) headers.set("Authorization", `Bearer ${token}`);
    if (origin) headers.set("Origin", origin);
    return new Request(`https://worker.example${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
}

function environment() {
    return {
        UPLOADS: new MemoryR2(),
        ALLOWED_ORIGIN: pageOrigin,
        UPLOAD_PAGE_URL: `${pageOrigin}/photobooth/`,
        OPERATOR_TOKEN: "test-operator-secret",
        INVITE_SECRET: "test-invite-signing-secret"
    };
}

test("private invite uploads images to R2 and operator pulls/acknowledges them", async () => {
    const env = environment();
    const operatorToken = env.OPERATOR_TOKEN;
    const inviteResponse = await worker.fetch(request("/api/operator/invites", {
        method: "POST",
        token: operatorToken
    }), env);
    assert.equal(inviteResponse.status, 200);
    const inviteUrl = new URL((await inviteResponse.json()).upload_url);
    assert.equal(inviteUrl.origin, pageOrigin);
    const inviteToken = inviteUrl.searchParams.get("invite");

    const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const createResponse = await worker.fetch(request("/api/upload/jobs", {
        method: "POST",
        origin: pageOrigin,
        body: {
            invite: inviteToken,
            name: "Test group",
            files: [{ name: "portrait.png", size: imageBytes.length, contentType: "image/png" }]
        }
    }), env);
    assert.equal(createResponse.status, 200);
    const { jobId } = await createResponse.json();

    const photoUrl = `https://worker.example/api/upload/jobs/${jobId}/photos/0`;
    const invalidPhotoResponse = await worker.fetch(new Request(photoUrl, {
        method: "PUT",
        headers: {
            Authorization: `Bearer ${inviteToken}`,
            Origin: pageOrigin
        },
        body: new Uint8Array(imageBytes.length).fill(1)
    }), env);
    assert.equal(invalidPhotoResponse.status, 400);

    const photoResponse = await worker.fetch(new Request(
        photoUrl,
        {
            method: "PUT",
            headers: {
                Authorization: `Bearer ${inviteToken}`,
                Origin: pageOrigin
            },
            body: imageBytes
        }
    ), env);
    assert.equal(photoResponse.status, 200);

    const completeResponse = await worker.fetch(request(`/api/upload/jobs/${jobId}/complete`, {
        method: "POST",
        token: inviteToken,
        origin: pageOrigin
    }), env);
    assert.equal(completeResponse.status, 200);

    const jobsResponse = await worker.fetch(request("/api/operator/jobs", {
        token: operatorToken
    }), env);
    const jobs = (await jobsResponse.json()).jobs;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].name, "Test group");
    assert.equal(jobs[0].photos[0].filename, "portrait.png");

    const download = await worker.fetch(request(`/api/operator/jobs/${jobId}/photos/0`, {
        token: operatorToken
    }), env);
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), imageBytes);

    const received = await worker.fetch(request(`/api/operator/jobs/${jobId}/received`, {
        method: "POST",
        token: operatorToken
    }), env);
    assert.equal(received.status, 200);
    assert.equal((await (await worker.fetch(request("/api/operator/jobs", {
        token: operatorToken
    }), env)).json()).jobs.length, 0);
    assert.ok(await env.UPLOADS.head(`photos/${jobId}/000.png`));
});

test("upload links are bound to one manifest and cannot create a second batch", async () => {
    const env = environment();
    const inviteResponse = await worker.fetch(request("/api/operator/invites", {
        method: "POST",
        token: env.OPERATOR_TOKEN
    }), env);
    const invite = new URL((await inviteResponse.json()).upload_url).searchParams.get("invite");
    const body = {
        invite,
        files: [{ name: "a.jpg", size: 2, contentType: "image/jpeg" }]
    };
    assert.equal((await worker.fetch(request("/api/upload/jobs", {
        method: "POST", body
    }), env)).status, 200);
    const repeated = await worker.fetch(request("/api/upload/jobs", {
        method: "POST", body
    }), env);
    assert.equal(repeated.status, 409);
});

test("worker rejects wrong origins and unauthenticated operator requests", async () => {
    const env = environment();
    const wrongOrigin = await worker.fetch(request("/api/health", { origin: "https://attacker.example" }), env);
    assert.equal(wrongOrigin.status, 403);
    const unauthorized = await worker.fetch(request("/api/operator/jobs"), env);
    assert.equal(unauthorized.status, 401);
});
