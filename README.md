# STI Photobooth

The public camera kiosk has been removed. Customers use a static upload page; the operator runs the Python app locally to receive jobs, arrange images, edit layouts, and generate print files.

## Architecture

```text
Customer browser
  └─ GitHub Pages static upload page
       └─ Cloudflare Worker (invite validation and API)
            └─ Private Cloudflare R2 bucket
                 ├─ photos/<job-id>/<index>.<ext>
                 └─ jobs/<job-id>.json   (upload queue and received state)
                      ↑
Local Python operator app ── outbound HTTPS poll/download/ack
```

There is **no SQL database** and no Flask app exposed to the internet. R2 object storage is the shared transport: image objects hold the files and a small JSON manifest is the queue record. The local app initiates all cloud requests, so the booth computer needs no inbound port forwarding or public IP. Pillow remains the local print renderer.

### Supabase alternative (not connected yet)

`supabase/schema.sql` creates a private Storage bucket and metadata tables for a possible Supabase migration. The per-image rows support selecting individual images or all pending images. After an image has been downloaded, validated, and safely saved locally, a trusted backend should mark it `cleanup_pending`, delete its object through the Supabase Storage API, then mark the row `deleted`. This makes cleanup retryable while retaining a small metadata/audit record. Do not delete from `storage.objects` with SQL; use the Storage API. The current app still uses Cloudflare R2 until the upload page, API, and local sync are migrated together.

Each private link is signed by the Worker, expires after 24 hours, and is bound to one upload batch. Images are limited to JPEG, PNG, or WebP, up to 30 files, 25 MB per image, and 200 MB per batch. A completed upload remains in R2 after the operator downloads it; download acknowledgement changes the manifest status but does not delete the originals. Configure an R2 lifecycle rule or manually remove old jobs if retention should be limited.

The object-manifest queue is designed for **one operator workstation**. Do not run simultaneous sync workers against the same bucket; R2 object updates do not provide a transactional queue claim. Repeated syncs from the same workstation are safe and will not re-download jobs already present locally.

## 1. Configure the GitHub Pages site

1. In `site/config.js`, set `apiBaseUrl` to the Worker URL you will deploy in the next step. It looks like `https://sti-photobooth-upload.<your-account>.workers.dev`.
2. Set `ALLOWED_ORIGIN` and `UPLOAD_PAGE_URL` in `cloudflare/wrangler.toml`:
   - `ALLOWED_ORIGIN` is the Pages origin only, e.g. `https://YOUR_GITHUB_USERNAME.github.io`.
   - `UPLOAD_PAGE_URL` is the full repository Pages URL, including its path and trailing slash, e.g. `https://YOUR_GITHUB_USERNAME.github.io/YOUR_REPOSITORY/`.
3. In the GitHub repository, open **Settings → Pages** and set the publishing source to **GitHub Actions**.
4. Push to the `Version_2` branch. The workflow at `.github/workflows/pages.yml` publishes the `site/` directory. The customer page URL is the value configured as `UPLOAD_PAGE_URL`.

The order above lets you reserve the final Worker URL before the first deployment. If the `workers.dev` URL differs from the placeholder, update `site/config.js` and push again to redeploy Pages.

## 2. Create and deploy the Cloudflare Worker and R2 bucket

Install Node.js/npm, create or log in to a Cloudflare account, then from the repository root:

```bash
npx wrangler login
npx wrangler r2 bucket create sti-photobooth-uploads
```

Create two independent random secrets locally:

```bash
python -c "import secrets; print(secrets.token_urlsafe(48))"
python -c "import secrets; print(secrets.token_urlsafe(48))"
```

Use the first for `OPERATOR_TOKEN`, the second for `INVITE_SECRET`. Do not put either value in source control or in the Pages JavaScript. Set the Worker secrets and deploy:

```bash
npx wrangler secret put OPERATOR_TOKEN --config cloudflare/wrangler.toml
npx wrangler secret put INVITE_SECRET --config cloudflare/wrangler.toml
npx wrangler deploy --config cloudflare/wrangler.toml
```

When Wrangler prompts for each secret, paste the generated value. The Worker uses the private R2 binding declared in `cloudflare/wrangler.toml`; R2 is never made public. `OPERATOR_TOKEN` authenticates the booth computer. `INVITE_SECRET` signs expiring upload links. The customer site only receives a signed invite URL, never either Worker secret.

Cloudflare currently lists free R2 allowances and a Workers Free request quota. Quotas, eligibility, and prices can change; see [R2 pricing](https://developers.cloudflare.com/r2/pricing/) and [Workers limits](https://developers.cloudflare.com/workers/platform/limits/). Monitor bucket usage and configure lifecycle cleanup for uploaded originals if appropriate.

## 3. Run the local operator app

Install Python 3.10+ and dependencies:

```bash
python -m pip install -r requirements.txt
```

In PowerShell, set the deployed Worker URL and the exact `OPERATOR_TOKEN` secret you created above, then start the app:

```powershell
$env:PORTAL_URL = "https://sti-photobooth-upload.YOUR_SUBDOMAIN.workers.dev"
$env:PORTAL_OPERATOR_TOKEN = "paste-the-OPERATOR_TOKEN-value-here"
python app.py
```

Open `http://127.0.0.1:5000`. Select **Create private upload link** and send that URL to the intended customer. The app checks for new uploads every 30 seconds; **Sync cloud uploads** checks immediately. A download is acknowledged in R2 after the local files have been validated and written. Original files remain in R2 and in the local `uploads/` folder.

For Bash shells, export the same variables:

```bash
export PORTAL_URL="https://sti-photobooth-upload.YOUR_SUBDOMAIN.workers.dev"
export PORTAL_OPERATOR_TOKEN="paste-the-OPERATOR_TOKEN-value-here"
python app.py
```

The Flask operator app binds to `127.0.0.1` by default. Keep it local; do not expose its admin endpoints to the public internet.

## Local development without deploying

To try the Pages uploader and Worker locally, use Wrangler's local R2 emulation plus a static file server. Set `ALLOWED_ORIGIN` in `cloudflare/wrangler.toml` to `http://127.0.0.1:8000`, set `UPLOAD_PAGE_URL` to `http://127.0.0.1:8000/`, and temporarily set `site/config.js` to `http://127.0.0.1:8787`. In separate terminals:

```bash
npx wrangler dev --config cloudflare/wrangler.toml \
  --var OPERATOR_TOKEN:local-operator-secret \
  --var INVITE_SECRET:local-invite-secret
```

```bash
python -m http.server 8000 --directory site
```

```bash
PORTAL_URL=http://127.0.0.1:8787 \
PORTAL_OPERATOR_TOKEN=local-operator-secret \
python app.py
```

Open `http://127.0.0.1:5000`, create a private link, and open it in a browser. Wrangler stores its local R2 simulation under `.wrangler/state/`; do not commit that data. Restore the production Pages/Worker URLs before deploying.

## Operator workflow

1. Upload a transparent PNG template or create a blank one.
2. Edit the layout: add rectangular or polygon slots, drag points, choose masks, zoom, reorder slots, and preview with selected photos.
3. Sync a customer upload or add local images, then select photos in the intended strip order.
4. Generate the JPEG strip and print-ready A4 PDF.

Layouts are stored as JSON beside each template and rendered locally by Pillow. Customer uploads and generated output stay operator-controlled; cloud originals are not automatically deleted.

## Tests

```bash
python -m unittest discover -s tests -v
node --test tests/worker.test.mjs
node --check cloudflare/worker.js
node --check site/upload.js
```
