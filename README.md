# STI Photobooth Operator System

The customer camera kiosk and self-service strip generation have been removed. The system now has two roles:

- **Hosted upload portal:** Customers upload JPEG, PNG, or WebP images using a private, one-use link. The portal stores the originals and queues each upload job.
- **Local operator app:** The booth workstation polls the portal over outbound HTTPS, downloads jobs, lets the operator select and order photos, edits templates, and creates a strip image and print-ready PDF.

The upload portal and operator app use the same Flask/Pillow codebase. The hosted portal does not expose operator or rendering endpoints. The image processor remains local to the operator workstation.

## Local operator workstation

1. Install Python 3.10+ and the dependencies:
   ```bash
   python -m pip install -r requirements.txt
   ```
2. Set `PORTAL_URL` to the hosted portal's HTTPS URL and `PORTAL_OPERATOR_TOKEN` to the same secret configured on the portal. Keep this secret private; do not commit it.
3. Start the operator app:
   ```bash
   python app.py
   ```
4. Open `http://127.0.0.1:5000`. The app checks for new cloud uploads every 30 seconds; **Sync cloud uploads** checks immediately.

On Windows PowerShell, set the connection variables before starting the app:

```powershell
$env:PORTAL_URL = "https://your-upload-host.example"
$env:PORTAL_OPERATOR_TOKEN = "your-long-random-secret"
python app.py
```

For a local WSGI server instead of Flask's development server:

```bash
waitress-serve --host=127.0.0.1 --port=5000 app:app
```

The app binds to loopback by default, so it is not exposed to the LAN. `DATA_DIR` can point to a dedicated local data directory; it holds received originals, generated print files, settings, and the portal queue database.

## Hosted upload portal

Deploy this repository to a Python host that provides **HTTPS and persistent disk storage**. Configure:

| Variable | Purpose |
| --- | --- |
| `APP_MODE` | Set to `portal`. |
| `DATA_DIR` | Path on the host's persistent disk. Uploaded originals and the SQLite queue are stored here. |
| `PORTAL_OPERATOR_TOKEN` | Long random secret used by the local operator app to claim/download jobs. |
| `PORT` | Listening port provided by the hosting platform, if applicable. |

Start the hosted service behind the provider's HTTPS termination:

```bash
waitress-serve --host=0.0.0.0 --port="$PORT" app:app
```

From the local operator app, create a private upload link and send it to the intended uploader. Each link expires after 24 hours and permits one batch of up to 30 images. Keep `PORTAL_OPERATOR_TOKEN` secret. Configure the local workstation with that token and the portal URL:

```bash
PORTAL_URL=https://your-upload-host.example
PORTAL_OPERATOR_TOKEN=your-long-random-secret
```

The portal needs persistent storage: ephemeral deployment filesystems will lose images and queue data on restart. Uploads are retained in cloud storage and in the local `uploads/` folder after synchronization; there is no automatic expiration or deletion.

## Operator workflow

1. Create a blank template or upload a transparent PNG overlay.
2. Select **Edit selected template** to add rectangular photo slots or draw polygon slots. Drag points/centers to position them, zoom to work precisely, choose a mask shape, move slots up/down to set photo order, and preview the current layout with selected job photos.
3. Sync a customer upload or add photos from the operator computer.
4. Select photos in the order they should appear, choose the template and copy count, then generate the strip and PDF.

Template slot configuration is saved as JSON beside its PNG and consumed by Pillow for final rendering. Generated files are saved in `outputs/`.

## Local development portal

The portal can be run locally for testing (use two terminals for portal and operator):

```bash
APP_MODE=portal PORT=5001 DATA_DIR=./portal-data \
PORTAL_OPERATOR_TOKEN=replace-with-a-long-random-secret python app.py
```

Set the operator process's `PORTAL_URL` to `http://127.0.0.1:5001` and use the same operator token. Create a test upload link from the operator page. Plain HTTP is permitted only for `localhost`/`127.0.0.1`; use HTTPS for any deployed portal.
