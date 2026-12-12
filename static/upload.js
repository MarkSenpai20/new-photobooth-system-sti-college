const uploadForm = document.getElementById('uploadForm');
const uploadStatus = document.getElementById('uploadStatus');
const inviteToken = document.getElementById('inviteToken').value;

if (!inviteToken) {
    uploadForm.querySelectorAll('input, button').forEach(control => { control.disabled = true; });
    uploadStatus.textContent = 'This page needs a private upload link from the booth operator.';
}

uploadForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!inviteToken) return;
    const files = document.getElementById('photos').files;
    if (!files.length || files.length > 30) {
        uploadStatus.textContent = 'Choose between 1 and 30 photos.';
        return;
    }

    const submitButton = uploadForm.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    uploadStatus.textContent = 'Uploading photos…';
    try {
        const response = await fetch('/api/portal/upload', {
            method: 'POST',
            body: new FormData(uploadForm)
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Upload failed.');
        uploadForm.reset();
        uploadForm.querySelectorAll('input, button').forEach(control => { control.disabled = true; });
        uploadStatus.textContent = 'Upload complete. The booth operator can now retrieve your photos.';
    } catch (error) {
        uploadStatus.textContent = error.message;
    } finally {
        submitButton.disabled = false;
    }
});
