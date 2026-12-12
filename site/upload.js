const form = document.getElementById("uploadForm");
const status = document.getElementById("uploadStatus");
const submitButton = document.getElementById("submitButton");
const progressWrap = document.getElementById("progressWrap");
const progressBar = document.getElementById("progressBar");
const progressText = document.getElementById("progressText");
const inviteToken = new URLSearchParams(window.location.search).get("invite") || "";
const apiBaseUrl = (window.PHOTOBOOTH_CONFIG?.apiBaseUrl || "").replace(/\/+$/, "");

function setStatus(message, kind = "") {
    status.textContent = message;
    status.className = kind;
}

async function jsonRequest(path, options = {}) {
    const response = await fetch(`${apiBaseUrl}${path}`, options);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || `Request failed (${response.status}).`);
    return payload;
}

if (!apiBaseUrl || apiBaseUrl.includes("YOUR-WORKER")) {
    form.querySelectorAll("input, button").forEach(control => { control.disabled = true; });
    setStatus("The upload page has not been connected to its upload service yet.", "error");
} else if (!inviteToken) {
    form.querySelectorAll("input, button").forEach(control => { control.disabled = true; });
    setStatus("Open the private upload link from the booth operator to send photos.", "error");
}

form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!apiBaseUrl || !inviteToken) return;

    const files = Array.from(document.getElementById("photos").files);
    const totalBytes = files.reduce((total, file) => total + file.size, 0);
    if (files.length < 1 || files.length > 30) {
        setStatus("Choose between 1 and 30 photos.", "error");
        return;
    }
    if (files.some(file => !["image/jpeg", "image/png", "image/webp"].includes(file.type))) {
        setStatus("Every file must be a JPEG, PNG, or WebP image.", "error");
        return;
    }
    if (files.some(file => file.size > 25 * 1024 * 1024) || totalBytes > 200 * 1024 * 1024) {
        setStatus("Each photo must be under 25 MB and the complete batch under 200 MB.", "error");
        return;
    }

    submitButton.disabled = true;
    progressWrap.hidden = false;
    setStatus("");
    try {
        const job = await jsonRequest("/api/upload/jobs", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                invite: inviteToken,
                name: document.getElementById("name").value,
                files: files.map(file => ({
                    name: file.name,
                    size: file.size,
                    contentType: file.type
                }))
            })
        });

        let bytesSent = 0;
        for (const [index, file] of files.entries()) {
            progressText.textContent = `Uploading photo ${index + 1} of ${files.length}…`;
            const response = await fetch(
                `${apiBaseUrl}/api/upload/jobs/${job.jobId}/photos/${index}`,
                {
                    method: "PUT",
                    headers: {
                        "Authorization": `Bearer ${inviteToken}`,
                        "Content-Type": "application/octet-stream"
                    },
                    body: file
                }
            );
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || `Photo ${index + 1} failed to upload.`);
            bytesSent += file.size;
            progressBar.style.width = `${Math.round(bytesSent / totalBytes * 100)}%`;
        }

        progressText.textContent = "Finalizing upload…";
        await jsonRequest(`/api/upload/jobs/${job.jobId}/complete`, {
            method: "POST",
            headers: { "Authorization": `Bearer ${inviteToken}` }
        });
        form.reset();
        form.querySelectorAll("input, button").forEach(control => { control.disabled = true; });
        progressBar.style.width = "100%";
        progressText.textContent = "Upload complete.";
        setStatus("Your photos are safely in the upload queue for the booth operator.", "success");
    } catch (error) {
        setStatus(error.message, "error");
        submitButton.disabled = false;
    }
});
