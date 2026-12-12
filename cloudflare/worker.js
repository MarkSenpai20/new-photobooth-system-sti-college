const MAX_FILES = 30;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_JOB_BYTES = 200 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const INVITE_LIFETIME_SECONDS = 24 * 60 * 60;

function responseHeaders(env, origin) {
    const headers = new Headers({
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
    });
    if (origin && origin === env.ALLOWED_ORIGIN) {
        headers.set("Access-Control-Allow-Origin", origin);
        headers.set("Vary", "Origin");
        headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
        headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
        headers.set("Access-Control-Max-Age", "600");
    }
    return headers;
}

function jsonResponse(env, origin, data, status = 200) {
    const headers = responseHeaders(env, origin);
    headers.set("Content-Type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(data), { status, headers });
}

function base64UrlEncode(bytes) {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64UrlDecode(value) {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
    return Uint8Array.from(atob(padded), character => character.charCodeAt(0));
}

async function hmacKey(secret) {
    return crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"]
    );
}

async function createInvite(env) {
    const payload = {
        jobId: crypto.randomUUID().replaceAll("-", ""),
        expiresAt: Math.floor(Date.now() / 1000) + INVITE_LIFETIME_SECONDS
    };
    const encodedPayload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
    const signature = await crypto.subtle.sign(
        "HMAC",
        await hmacKey(env.INVITE_SECRET),
        new TextEncoder().encode(encodedPayload)
    );
    return `${encodedPayload}.${base64UrlEncode(new Uint8Array(signature))}`;
}

async function readInvite(env, token) {
    if (!env.INVITE_SECRET || typeof token !== "string") return null;
    const [encodedPayload, encodedSignature, ...extra] = token.split(".");
    if (!encodedPayload || !encodedSignature || extra.length) return null;
    let signature;
    let payload;
    try {
        signature = base64UrlDecode(encodedSignature);
        payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(encodedPayload)));
    } catch {
        return null;
    }
    const valid = await crypto.subtle.verify(
        "HMAC",
        await hmacKey(env.INVITE_SECRET),
        signature,
        new TextEncoder().encode(encodedPayload)
    );
    if (!valid || !/^[a-f0-9]{32}$/.test(payload.jobId) ||
        !Number.isInteger(payload.expiresAt) || payload.expiresAt <= Date.now() / 1000) {
        return null;
    }
    return payload;
}

function operatorAuthorized(request, env) {
    const expected = env.OPERATOR_TOKEN;
    const supplied = request.headers.get("Authorization") || "";
    return Boolean(expected && supplied === `Bearer ${expected}`);
}

function sanitizeFilename(value) {
    const name = String(value || "").replaceAll("\\", "/").split("/").pop();
    const cleaned = name.replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 120);
    const extension = cleaned.slice(cleaned.lastIndexOf(".")).toLowerCase();
    if (!cleaned || !ALLOWED_EXTENSIONS.has(extension)) return null;
    return { name: cleaned, extension };
}

function imageSignatureMatches(extension, bytes) {
    if (extension === ".jpg" || extension === ".jpeg") {
        return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    }
    if (extension === ".png") {
        return [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
            .every((byte, index) => bytes[index] === byte);
    }
    return bytes.length >= 12 &&
        new TextDecoder().decode(bytes.slice(0, 4)) === "RIFF" &&
        new TextDecoder().decode(bytes.slice(8, 12)) === "WEBP";
}

async function readManifest(env, jobId) {
    const object = await env.UPLOADS.get(`jobs/${jobId}.json`);
    if (!object) return null;
    try {
        return await object.json();
    } catch {
        throw new Error("Stored job manifest is invalid.");
    }
}

async function createUploadJob(request, env, origin) {
    const body = await request.json();
    const invite = await readInvite(env, body.invite);
    if (!invite) return jsonResponse(env, origin, { error: "This upload link has expired or is invalid." }, 403);
    if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > MAX_FILES) {
        return jsonResponse(env, origin, { error: `Choose between 1 and ${MAX_FILES} photos.` }, 400);
    }
    const existing = await env.UPLOADS.head(`jobs/${invite.jobId}.json`);
    if (existing) {
        return jsonResponse(env, origin, { error: "This upload link has already been used." }, 409);
    }

    let totalBytes = 0;
    const files = [];
    for (const [index, file] of body.files.entries()) {
        const safeName = sanitizeFilename(file.name);
        const size = Number(file.size);
        if (!safeName || !Number.isSafeInteger(size) || size < 1 || size > MAX_FILE_BYTES) {
            return jsonResponse(env, origin, {
                error: `Each photo must be JPEG, PNG, or WebP and no larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`
            }, 400);
        }
        totalBytes += size;
        if (totalBytes > MAX_JOB_BYTES) {
            return jsonResponse(env, origin, { error: "The upload batch cannot exceed 200 MB." }, 400);
        }
        files.push({
            index,
            filename: safeName.name,
            contentType: ["image/jpeg", "image/png", "image/webp"].includes(file.contentType)
                ? file.contentType
                : "application/octet-stream",
            size,
            key: `photos/${invite.jobId}/${String(index).padStart(3, "0")}${safeName.extension}`
        });
    }

    const manifest = {
        id: invite.jobId,
        name: String(body.name || "Image upload").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100) || "Image upload",
        status: "uploading",
        createdAt: new Date().toISOString(),
        files
    };
    await env.UPLOADS.put(`jobs/${invite.jobId}.json`, JSON.stringify(manifest), {
        httpMetadata: { contentType: "application/json" }
    });
    return jsonResponse(env, origin, { success: true, jobId: invite.jobId });
}

async function uploadPhoto(request, env, origin, jobId, fileIndex) {
    const invite = await readInvite(env, (request.headers.get("Authorization") || "").replace(/^Bearer /, ""));
    if (!invite || invite.jobId !== jobId) {
        return jsonResponse(env, origin, { error: "This upload link is invalid or expired." }, 403);
    }
    const manifest = await readManifest(env, jobId);
    if (!manifest || manifest.status !== "uploading") {
        return jsonResponse(env, origin, { error: "This upload is no longer accepting files." }, 409);
    }
    const file = manifest.files[fileIndex];
    if (!file) return jsonResponse(env, origin, { error: "Photo index is invalid." }, 404);
    if (!request.body) return jsonResponse(env, origin, { error: "Photo body is empty." }, 400);

    let receivedBytes = 0;
    let prefix = new Uint8Array(0);
    const checkedBody = request.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
            receivedBytes += chunk.byteLength;
            if (receivedBytes > file.size || receivedBytes > MAX_FILE_BYTES) {
                throw new Error("Uploaded file is larger than declared.");
            }
            if (prefix.length < 12) {
                const bytesNeeded = 12 - prefix.length;
                const prefixPart = chunk.slice(0, bytesNeeded);
                const nextPrefix = new Uint8Array(prefix.length + prefixPart.length);
                nextPrefix.set(prefix);
                nextPrefix.set(prefixPart, prefix.length);
                prefix = nextPrefix;
            }
            controller.enqueue(chunk);
        },
        flush() {
            if (receivedBytes !== file.size) {
                throw new Error("Uploaded file size does not match the upload declaration.");
            }
            const extension = file.filename.slice(file.filename.lastIndexOf(".")).toLowerCase();
            if (!imageSignatureMatches(extension, prefix)) {
                throw new Error("The uploaded file content does not match its image type.");
            }
        }
    }));
    try {
        const fixedLength = new FixedLengthStream(file.size);
        const streamToR2 = checkedBody.pipeTo(fixedLength.writable);
        const uploadToR2 = env.UPLOADS.put(file.key, fixedLength.readable, {
            httpMetadata: { contentType: file.contentType },
            customMetadata: { jobId, index: String(fileIndex) }
        });
        await Promise.all([streamToR2, uploadToR2]);
    } catch (error) {
        return jsonResponse(env, origin, { error: error.message || "Photo upload failed." }, 400);
    }
    return jsonResponse(env, origin, { success: true });
}

async function completeUpload(request, env, origin, jobId) {
    const invite = await readInvite(env, (request.headers.get("Authorization") || "").replace(/^Bearer /, ""));
    if (!invite || invite.jobId !== jobId) {
        return jsonResponse(env, origin, { error: "This upload link is invalid or expired." }, 403);
    }
    const manifest = await readManifest(env, jobId);
    if (!manifest) return jsonResponse(env, origin, { error: "Upload job not found." }, 404);
    if (manifest.status === "pending") return jsonResponse(env, origin, { success: true });
    if (manifest.status !== "uploading") {
        return jsonResponse(env, origin, { error: "Upload job cannot be completed." }, 409);
    }
    for (const file of manifest.files) {
        const object = await env.UPLOADS.head(file.key);
        if (!object || object.size !== file.size) {
            return jsonResponse(env, origin, { error: `Photo upload is incomplete: ${file.filename}` }, 409);
        }
    }
    manifest.status = "pending";
    manifest.completedAt = new Date().toISOString();
    await env.UPLOADS.put(`jobs/${jobId}.json`, JSON.stringify(manifest), {
        httpMetadata: { contentType: "application/json" }
    });
    return jsonResponse(env, origin, { success: true });
}

async function listPendingJobs(env, origin) {
    const jobs = [];
    let cursor;
    do {
        const page = await env.UPLOADS.list({ prefix: "jobs/", limit: 1000, cursor });
        for (const object of page.objects) {
            if (jobs.length >= 100) break;
            const stored = await env.UPLOADS.get(object.key);
            if (!stored) continue;
            const manifest = await stored.json();
            if (manifest.status === "pending") {
                jobs.push({
                    id: manifest.id,
                    name: manifest.name,
                    created_at: manifest.createdAt,
                    photos: manifest.files.map(file => ({
                        filename: file.filename,
                        content_type: file.contentType,
                        size: file.size
                    }))
                });
            }
        }
        cursor = page.truncated ? page.cursor : undefined;
    } while (cursor && jobs.length < 100);
    jobs.sort((left, right) => left.created_at.localeCompare(right.created_at));
    return jsonResponse(env, origin, { jobs: jobs.slice(0, 100) });
}

async function operatorJobRoute(request, env, origin, path) {
    if (!operatorAuthorized(request, env)) {
        return jsonResponse(env, origin, { error: "Unauthorized." }, 401);
    }
    if (path === "/api/operator/invites" && request.method === "POST") {
        if (!env.UPLOAD_PAGE_URL || !env.INVITE_SECRET) {
            return jsonResponse(env, origin, { error: "Worker upload page URL or invite secret is not configured." }, 503);
        }
        const invite = await createInvite(env);
        const uploadUrl = new URL(env.UPLOAD_PAGE_URL);
        uploadUrl.searchParams.set("invite", invite);
        return jsonResponse(env, origin, { upload_url: uploadUrl.toString() });
    }
    if (path === "/api/operator/jobs" && request.method === "GET") {
        return listPendingJobs(env, origin);
    }

    const photoMatch = path.match(/^\/api\/operator\/jobs\/([a-f0-9]{32})\/photos\/(\d+)$/);
    if (photoMatch && request.method === "GET") {
        const [, jobId, indexText] = photoMatch;
        const manifest = await readManifest(env, jobId);
        const file = manifest?.files[Number(indexText)];
        if (!manifest || !file || !["pending", "received"].includes(manifest.status)) {
            return jsonResponse(env, origin, { error: "Photo not found." }, 404);
        }
        const object = await env.UPLOADS.get(file.key);
        if (!object) return jsonResponse(env, origin, { error: "Photo object is missing." }, 404);
        const headers = responseHeaders(env, origin);
        object.writeHttpMetadata(headers);
        headers.set("Content-Length", String(object.size));
        headers.set("Content-Disposition", `attachment; filename="${file.filename.replaceAll('"', "")}"`);
        return new Response(object.body, { headers });
    }

    const receivedMatch = path.match(/^\/api\/operator\/jobs\/([a-f0-9]{32})\/received$/);
    if (receivedMatch && request.method === "POST") {
        const [, jobId] = receivedMatch;
        const manifest = await readManifest(env, jobId);
        if (!manifest) return jsonResponse(env, origin, { error: "Job not found." }, 404);
        if (manifest.status !== "received") {
            manifest.status = "received";
            manifest.receivedAt = new Date().toISOString();
            await env.UPLOADS.put(`jobs/${jobId}.json`, JSON.stringify(manifest), {
                httpMetadata: { contentType: "application/json" }
            });
        }
        return jsonResponse(env, origin, { success: true });
    }
    return jsonResponse(env, origin, { error: "Not found." }, 404);
}

async function handleRequest(request, env) {
    const origin = request.headers.get("Origin");
    if (origin && origin !== env.ALLOWED_ORIGIN) {
        return jsonResponse(env, origin, { error: "Origin is not allowed." }, 403);
    }
    if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: responseHeaders(env, origin) });
    }

    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === "/api/health" && request.method === "GET") {
        return jsonResponse(env, origin, { success: true });
    }
    if (pathname === "/api/upload/jobs" && request.method === "POST") {
        return createUploadJob(request, env, origin);
    }
    const photoUploadMatch = pathname.match(/^\/api\/upload\/jobs\/([a-f0-9]{32})\/photos\/(\d+)$/);
    if (photoUploadMatch && request.method === "PUT") {
        return uploadPhoto(request, env, origin, photoUploadMatch[1], Number(photoUploadMatch[2]));
    }
    const completeMatch = pathname.match(/^\/api\/upload\/jobs\/([a-f0-9]{32})\/complete$/);
    if (completeMatch && request.method === "POST") {
        return completeUpload(request, env, origin, completeMatch[1]);
    }
    if (pathname.startsWith("/api/operator/")) {
        return operatorJobRoute(request, env, origin, pathname);
    }
    return jsonResponse(env, origin, { error: "Not found." }, 404);
}

export default {
    async fetch(request, env) {
        try {
            return await handleRequest(request, env);
        } catch (error) {
            console.error("Request failed", error);
            const origin = request.headers.get("Origin");
            return jsonResponse(env, origin, { error: "The upload service could not complete that request." }, 500);
        }
    }
};
