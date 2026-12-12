import hmac
import hashlib
import io
import json
import os
import secrets
import shutil
import sqlite3
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from flask import Flask, abort, jsonify, render_template, request, send_from_directory
from PIL import Image, ImageDraw, UnidentifiedImageError
from werkzeug.utils import secure_filename

from image_processor import create_a4_layout, create_photostrip


ROOT_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("DATA_DIR", ROOT_DIR)).resolve()
PORTAL_MODE = os.environ.get("APP_MODE", "operator").lower() == "portal"
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
MAX_PORTAL_PHOTOS = 30
MAX_TEMPLATE_PIXELS = 30_000_000
MAX_INPUT_PIXELS = 60_000_000

app = Flask(__name__)
app.config.update(
    DATA_DIR=str(DATA_DIR),
    UPLOAD_FOLDER=str(DATA_DIR / "uploads"),
    OUTPUT_FOLDER=str(DATA_DIR / "outputs"),
    TEMPLATE_FOLDER=str(ROOT_DIR / "assets" / "templates"),
    STICKER_FOLDER=str(ROOT_DIR / "assets" / "stickers"),
    MAX_CONTENT_LENGTH=200 * 1024 * 1024,
)

for folder_key in ("UPLOAD_FOLDER", "OUTPUT_FOLDER", "TEMPLATE_FOLDER", "STICKER_FOLDER"):
    Path(app.config[folder_key]).mkdir(parents=True, exist_ok=True)

SETTINGS_FILE = DATA_DIR / "settings.json"
PORTAL_DB = DATA_DIR / "portal.sqlite3"


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def db_connect():
    connection = sqlite3.connect(PORTAL_DB, timeout=30)
    connection.row_factory = sqlite3.Row
    return connection


@contextmanager
def db_session():
    connection = db_connect()
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def init_portal_db():
    with db_session() as db:
        db.executescript(
            """
            CREATE TABLE IF NOT EXISTS portal_jobs (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'received')),
                created_at TEXT NOT NULL,
                lease_until REAL
            );
            CREATE TABLE IF NOT EXISTS portal_photos (
                id TEXT PRIMARY KEY,
                job_id TEXT NOT NULL REFERENCES portal_jobs(id),
                filename TEXT NOT NULL,
                stored_name TEXT NOT NULL,
                content_type TEXT NOT NULL,
                size INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS portal_invites (
                token_hash TEXT PRIMARY KEY,
                created_at TEXT NOT NULL,
                expires_at REAL NOT NULL,
                used_at TEXT
            );
            CREATE INDEX IF NOT EXISTS portal_jobs_status_created
                ON portal_jobs(status, created_at);
            """
        )


init_portal_db()


@app.before_request
def restrict_portal_routes():
    if PORTAL_MODE and request.endpoint not in {
        "static",
        "home",
        "upload_page",
        "upload_invite_page",
        "portal_upload",
        "portal_claim_job",
        "portal_create_invite",
        "portal_download_photo",
        "portal_job_action",
    }:
        abort(404)


def load_settings():
    if SETTINGS_FILE.exists():
        with SETTINGS_FILE.open("r", encoding="utf-8") as settings_file:
            data = json.load(settings_file)
    else:
        data = {}
    return {
        "active_template": data.get("active_template"),
        "auto_print": bool(data.get("auto_print", False)),
        "copies": int(data.get("copies", 1)),
    }


def save_settings(settings):
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    temporary_path = SETTINGS_FILE.with_suffix(".tmp")
    temporary_path.write_text(json.dumps(settings, indent=2), encoding="utf-8")
    os.replace(temporary_path, SETTINGS_FILE)


def is_operator_request():
    configured_token = os.environ.get("PORTAL_OPERATOR_TOKEN", "")
    if not configured_token:
        return False, ("Portal operator API is not configured.", 503)
    supplied_token = request.headers.get("Authorization", "")
    expected = f"Bearer {configured_token}"
    if not hmac.compare_digest(supplied_token, expected):
        return False, ("Unauthorized.", 401)
    return True, None


def portal_operator_required():
    authorized, error = is_operator_request()
    if not authorized:
        message, status = error
        return jsonify({"error": message}), status
    return None


def portal_is_enabled():
    return PORTAL_MODE


def invite_token_hash(token):
    if not isinstance(token, str) or not 32 <= len(token) <= 128:
        return None
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def invite_is_available(token):
    token_hash = invite_token_hash(token)
    if not token_hash:
        return False
    with db_session() as db:
        row = db.execute(
            "SELECT 1 FROM portal_invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
            (token_hash, time.time()),
        ).fetchone()
    return row is not None


def valid_image_file(path):
    try:
        with Image.open(path) as image:
            if image.format not in {"JPEG", "PNG", "WEBP"}:
                return False
            if image.width * image.height > MAX_INPUT_PIXELS:
                return False
            image.verify()
        return True
    except (
        UnidentifiedImageError,
        OSError,
        Image.DecompressionBombError,
        Image.DecompressionBombWarning,
    ):
        return False


def safe_photo_name(original_name, index):
    extension = Path(secure_filename(original_name)).suffix.lower()
    if extension not in IMAGE_EXTENSIONS:
        return None
    return f"photo-{index:03d}{extension}"


def local_job_path(job_id):
    try:
        normalized_id = uuid.UUID(job_id).hex
    except (ValueError, TypeError, AttributeError):
        return None
    return Path(app.config["UPLOAD_FOLDER"]) / normalized_id


def read_job(job_dir):
    metadata_path = job_dir / "job.json"
    if not metadata_path.is_file():
        return None
    try:
        metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    photos = sorted(
        path.name
        for path in job_dir.iterdir()
        if path.is_file() and path.suffix.lower() in IMAGE_EXTENSIONS
    )
    metadata["photos"] = photos
    return metadata


def local_jobs():
    jobs = []
    for path in Path(app.config["UPLOAD_FOLDER"]).iterdir():
        if not path.is_dir() or path.name.startswith("."):
            continue
        job = read_job(path)
        if job:
            jobs.append(job)
    return sorted(jobs, key=lambda job: job.get("created_at", ""), reverse=True)


def create_local_job(name, files):
    job_id = uuid.uuid4().hex
    job_dir = Path(app.config["UPLOAD_FOLDER"]) / job_id
    job_dir.mkdir(parents=True, exist_ok=False)
    saved_files = []
    try:
        for index, file_storage in enumerate(files, start=1):
            if not file_storage or not file_storage.filename:
                continue
            filename = safe_photo_name(file_storage.filename, index)
            if filename is None:
                raise ValueError(f"Unsupported image type: {file_storage.filename}")
            destination = job_dir / filename
            file_storage.save(destination)
            if not valid_image_file(destination):
                raise ValueError(f"Could not read uploaded image: {file_storage.filename}")
            saved_files.append(filename)
        if not saved_files:
            raise ValueError("Choose at least one valid image.")
        metadata = {
            "id": job_id,
            "name": name.strip()[:100] or "Image upload",
            "created_at": utc_now(),
            "source": "local",
        }
        (job_dir / "job.json").write_text(json.dumps(metadata, indent=2), encoding="utf-8")
        return read_job(job_dir)
    except Exception:
        shutil.rmtree(job_dir, ignore_errors=True)
        raise


def portal_job_payload(db, job_row):
    photos = db.execute(
        """
        SELECT id, filename, content_type, size
        FROM portal_photos WHERE job_id = ? ORDER BY rowid
        """,
        (job_row["id"],),
    ).fetchall()
    return {
        "id": job_row["id"],
        "name": job_row["name"],
        "created_at": job_row["created_at"],
        "photos": [dict(photo) for photo in photos],
    }


def portal_connection():
    portal_url = os.environ.get("PORTAL_URL", "").strip().rstrip("/")
    token = os.environ.get("PORTAL_OPERATOR_TOKEN", "")
    if not portal_url or not token:
        raise RuntimeError("Set PORTAL_URL and PORTAL_OPERATOR_TOKEN to enable cloud syncing.")
    parsed_url = urllib.parse.urlsplit(portal_url)
    if parsed_url.username or parsed_url.password or parsed_url.query or parsed_url.fragment:
        raise RuntimeError("PORTAL_URL must not include credentials, query parameters, or a fragment.")
    if not parsed_url.hostname:
        raise RuntimeError("PORTAL_URL must include a hostname.")
    if parsed_url.path not in ("", "/"):
        raise RuntimeError("PORTAL_URL must be the portal origin without a path.")
    if parsed_url.scheme != "https" and not (
        parsed_url.scheme == "http" and parsed_url.hostname in {"localhost", "127.0.0.1"}
    ):
        raise RuntimeError("PORTAL_URL must use HTTPS except for localhost development.")
    return portal_url, token


def portal_request(path, data=None, method=None):
    portal_url, token = portal_connection()
    body = json.dumps(data).encode("utf-8") if data is not None else None
    headers = {"Authorization": f"Bearer {token}"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    request_object = urllib.request.Request(
        f"{portal_url}{path}", data=body, headers=headers, method=method or ("POST" if body else "GET")
    )
    with urllib.request.urlopen(request_object, timeout=45) as response:
        return response.read()


def portal_download(path, destination):
    portal_url, token = portal_connection()
    request_object = urllib.request.Request(
        f"{portal_url}{path}",
        headers={"Authorization": f"Bearer {token}"},
    )
    max_file_size = 200 * 1024 * 1024
    with urllib.request.urlopen(request_object, timeout=45) as response, destination.open("wb") as target:
        content_length = response.headers.get("Content-Length")
        if content_length and int(content_length) > max_file_size:
            raise ValueError("A cloud image is larger than the 200 MB per-file limit.")
        total_size = 0
        while chunk := response.read(1024 * 1024):
            total_size += len(chunk)
            if total_size > max_file_size:
                raise ValueError("A cloud image is larger than the 200 MB per-file limit.")
            target.write(chunk)


def pull_remote_job():
    claim_response = portal_request("/api/portal/jobs/claim", {})
    job = json.loads(claim_response.decode("utf-8"))
    if not job.get("job"):
        return None

    remote_job = job["job"]
    remote_id = str(uuid.UUID(remote_job["id"]).hex)
    final_dir = Path(app.config["UPLOAD_FOLDER"]) / remote_id
    if final_dir.exists():
        portal_request(f"/api/portal/jobs/{remote_id}/received", {})
        return remote_id

    temporary_dir = Path(tempfile.mkdtemp(prefix=".pull-", dir=app.config["UPLOAD_FOLDER"]))
    try:
        downloaded_names = []
        for index, photo in enumerate(remote_job["photos"], start=1):
            extension = Path(secure_filename(photo["filename"])).suffix.lower()
            if extension not in IMAGE_EXTENSIONS:
                raise ValueError("The portal returned an unsupported image extension.")
            local_name = f"photo-{index:03d}{extension}"
            photo_path = temporary_dir / local_name
            portal_download(
                f"/api/portal/jobs/{remote_id}/photos/{photo['id']}",
                photo_path,
            )
            if not valid_image_file(photo_path):
                raise ValueError(f"The downloaded image {local_name} is invalid.")
            downloaded_names.append(local_name)

        metadata = {
            "id": remote_id,
            "name": remote_job["name"],
            "created_at": remote_job["created_at"],
            "source": "portal",
            "portal_job_id": remote_id,
            "photos": downloaded_names,
        }
        (temporary_dir / "job.json").write_text(json.dumps(metadata, indent=2), encoding="utf-8")
        os.replace(temporary_dir, final_dir)
        portal_request(f"/api/portal/jobs/{remote_id}/received", {})
        return remote_id
    except Exception:
        if temporary_dir.exists():
            shutil.rmtree(temporary_dir, ignore_errors=True)
        portal_request(f"/api/portal/jobs/{remote_id}/release", {})
        raise


def validate_layout_config(config, template_path):
    if not isinstance(config, dict) or not isinstance(config.get("slots", []), list):
        raise ValueError("Layout must contain a slots list.")
    with Image.open(template_path) as template:
        width, height = template.size
    if len(config.get("slots", [])) > 100:
        raise ValueError("A layout cannot have more than 100 photo slots.")
    for slot in config.get("slots", []):
        points = slot.get("points") if isinstance(slot, dict) else None
        if not isinstance(points, list) or not 3 <= len(points) <= 100:
            raise ValueError("Each photo slot needs between 3 and 100 points.")
        if slot.get("shape", "rect") not in {"rect", "rectangle", "circle", "star"}:
            raise ValueError("Unsupported photo slot shape.")
        for point in points:
            if not isinstance(point, dict):
                raise ValueError("Layout points must have x and y coordinates.")
            try:
                x, y = float(point["x"]), float(point["y"])
            except (KeyError, TypeError, ValueError):
                raise ValueError("Layout points must have numeric x and y coordinates.")
            if not (0 <= x <= width and 0 <= y <= height):
                raise ValueError("Layout points must be inside the template.")


@app.errorhandler(413)
def request_too_large(_error):
    return jsonify({"error": "The upload is too large. Maximum request size is 200 MB."}), 413


@app.route("/")
def home():
    if portal_is_enabled():
        return render_template("upload.html", invite_token="")
    return render_template("admin.html")


@app.route("/upload")
def upload_page():
    if not portal_is_enabled():
        return "Not found", 404
    return render_template("upload.html", invite_token="")


@app.route("/upload/<token>")
def upload_invite_page(token):
    if not portal_is_enabled() or not invite_is_available(token):
        return "This private upload link is invalid or has already been used.", 404
    return render_template("upload.html", invite_token=token)


@app.route("/admin")
def admin():
    return render_template("admin.html")


@app.route("/api/settings", methods=["GET", "POST"])
def api_settings():
    if request.method == "POST":
        data = request.get_json(silent=True) or {}
        settings = load_settings()
        if "active_template" in data:
            template = secure_filename(str(data["active_template"])) if data["active_template"] else None
            if template and not (Path(app.config["TEMPLATE_FOLDER"]) / template).is_file():
                return jsonify({"error": "Template not found."}), 400
            settings["active_template"] = template
        if "auto_print" in data:
            settings["auto_print"] = bool(data["auto_print"])
        if "copies" in data:
            try:
                copies = int(data["copies"])
            except (TypeError, ValueError):
                return jsonify({"error": "Copies must be a number from 1 to 4."}), 400
            if not 1 <= copies <= 4:
                return jsonify({"error": "Copies must be a number from 1 to 4."}), 400
            settings["copies"] = copies
        save_settings(settings)
        return jsonify({"success": True, "settings": settings})
    return jsonify(load_settings())


@app.route("/api/templates", methods=["GET", "POST"])
def api_templates():
    if request.method == "POST":
        uploaded_file = request.files.get("template")
        if not uploaded_file or not uploaded_file.filename:
            return jsonify({"error": "Choose a PNG template."}), 400
        filename = secure_filename(uploaded_file.filename)
        if Path(filename).suffix.lower() != ".png":
            return jsonify({"error": "Templates must be PNG images."}), 400
        destination = Path(app.config["TEMPLATE_FOLDER"]) / filename
        uploaded_file.save(destination)
        if not valid_image_file(destination):
            destination.unlink(missing_ok=True)
            return jsonify({"error": "The uploaded template is not a valid PNG image."}), 400
        return jsonify({"success": True, "filename": filename})
    templates = sorted(
        path.name
        for path in Path(app.config["TEMPLATE_FOLDER"]).iterdir()
        if path.suffix.lower() == ".png"
    )
    return jsonify({"templates": templates})


@app.route("/api/templates/create_plain", methods=["POST"])
def create_plain_template():
    data = request.get_json(silent=True) or {}
    name = str(data.get("name", "untitled")).strip()
    safe_name = "".join(char for char in name if char.isalnum() or char in "-_").rstrip() or "untitled"
    if not safe_name.startswith("plain_"):
        safe_name = f"plain_{safe_name}"
    try:
        width, height = int(data.get("width", 600)), int(data.get("height", 1800))
    except (TypeError, ValueError):
        return jsonify({"error": "Template dimensions must be whole numbers."}), 400
    if width < 100 or height < 100 or width * height > MAX_TEMPLATE_PIXELS:
        return jsonify({"error": "Dimensions must be at least 100 px and no more than 30 megapixels."}), 400
    filename = f"{safe_name}.png"
    image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    image.save(Path(app.config["TEMPLATE_FOLDER"]) / filename, "PNG")
    return jsonify({"success": True, "filename": filename})


@app.route("/api/templates/<path:filename>")
def get_template(filename):
    filename = secure_filename(filename)
    template_path = Path(app.config["TEMPLATE_FOLDER"]) / filename
    if not template_path.is_file():
        return "Not found", 404
    if filename.startswith("plain_"):
        with Image.open(template_path) as source:
            image = source.convert("RGBA")
        config_path = template_path.with_name(f"{filename}.json")
        if config_path.is_file():
            config = json.loads(config_path.read_text(encoding="utf-8"))
            draw = ImageDraw.Draw(image)
            for slot in config.get("slots", []):
                points = [(point["x"], point["y"]) for point in slot["points"]]
                draw.polygon(points, fill=(200, 200, 200, 255), outline=(150, 150, 150, 255))
        else:
            draw = ImageDraw.Draw(image)
            margin = 30
            slot_height = max(1, (image.height - 4 * margin - 150) // 3)
            slot_width = max(1, image.width - 2 * margin)
            for index in range(3):
                top = margin + index * (slot_height + margin)
                draw.rectangle(
                    [margin, top, margin + slot_width, top + slot_height],
                    fill=(200, 200, 200, 255),
                    outline=(150, 150, 150, 255),
                )
        output = io.BytesIO()
        image.save(output, format="PNG")
        output.seek(0)
        return send_file(output, mimetype="image/png")
    return send_from_directory(app.config["TEMPLATE_FOLDER"], filename)


@app.route("/api/templates/<path:filename>/config", methods=["GET", "POST"])
def template_config(filename):
    filename = secure_filename(filename)
    template_path = Path(app.config["TEMPLATE_FOLDER"]) / filename
    if not template_path.is_file():
        return jsonify({"error": "Template not found."}), 404
    config_path = template_path.with_name(f"{filename}.json")
    if request.method == "POST":
        config = request.get_json(silent=True)
        try:
            validate_layout_config(config, template_path)
        except ValueError as error:
            return jsonify({"error": str(error)}), 400
        config_path.write_text(json.dumps(config, indent=2), encoding="utf-8")
        return jsonify({"success": True})
    if config_path.is_file():
        return jsonify(json.loads(config_path.read_text(encoding="utf-8")))
    return jsonify({"slots": []})


@app.route("/api/stickers")
def api_stickers():
    stickers = sorted(
        path.name for path in Path(app.config["STICKER_FOLDER"]).iterdir()
        if path.suffix.lower() == ".png"
    )
    return jsonify({"stickers": stickers})


@app.route("/api/stickers/<path:filename>")
def get_sticker(filename):
    return send_from_directory(app.config["STICKER_FOLDER"], secure_filename(filename))


@app.route("/api/jobs", methods=["GET", "POST"])
def api_jobs():
    if request.method == "POST":
        files = request.files.getlist("photos")
        try:
            job = create_local_job(request.form.get("name", "Local upload"), files)
        except ValueError as error:
            return jsonify({"error": str(error)}), 400
        return jsonify({"success": True, "job": job}), 201
    return jsonify({"jobs": local_jobs()})


@app.route("/api/jobs/<job_id>/photos/<path:filename>")
def local_job_photo(job_id, filename):
    job_dir = local_job_path(job_id)
    safe_filename = secure_filename(filename)
    if not job_dir or safe_filename != filename or not (job_dir / filename).is_file():
        return "Not found", 404
    return send_from_directory(job_dir, filename)


@app.route("/api/jobs/<job_id>/preview", methods=["POST"])
def preview_job_layout(job_id):
    job_dir = local_job_path(job_id)
    if not job_dir or not job_dir.is_dir():
        return jsonify({"error": "Job not found."}), 404
    job = read_job(job_dir)
    data = request.get_json(silent=True) or {}
    selected = data.get("selected_photos", [])
    if not isinstance(selected, list) or not selected:
        return jsonify({"error": "Select at least one photo for the preview."}), 400
    if any(not isinstance(name, str) or name not in job["photos"] for name in selected):
        return jsonify({"error": "One or more selected photos are not in this job."}), 400

    template_name = secure_filename(str(data.get("template", "")))
    template_path = Path(app.config["TEMPLATE_FOLDER"]) / template_name
    if not template_name or not template_path.is_file():
        return jsonify({"error": "Select an existing template to preview its layout."}), 400
    config = {"slots": data.get("slots", [])}
    try:
        validate_layout_config(config, template_path)
    except ValueError as error:
        return jsonify({"error": str(error)}), 400

    preview_filename = f"{job_dir.name}_layout_preview.png"
    preview_path = Path(app.config["OUTPUT_FOLDER"]) / preview_filename
    create_photostrip(
        [str(job_dir / filename) for filename in selected],
        str(preview_path),
        str(template_path),
        bg_color="#ffffff",
        shapes=[],
        overlays_data=[],
        layout_config=config,
    )
    return jsonify({"success": True, "preview_url": f"/outputs/{preview_filename}"})


@app.route("/api/jobs/<job_id>/generate", methods=["POST"])
def generate_job(job_id):
    job_dir = local_job_path(job_id)
    if not job_dir or not job_dir.is_dir():
        return jsonify({"error": "Job not found."}), 404
    job = read_job(job_dir)
    data = request.get_json(silent=True) or {}
    selected = data.get("selected_photos", [])
    if not isinstance(selected, list) or not selected:
        return jsonify({"error": "Select at least one photo."}), 400
    if any(not isinstance(name, str) or name not in job["photos"] for name in selected):
        return jsonify({"error": "One or more selected photos are not in this job."}), 400

    settings = load_settings()
    template_name = data.get("template", settings.get("active_template"))
    template_path = None
    if template_name:
        template_name = secure_filename(str(template_name))
        template_path = Path(app.config["TEMPLATE_FOLDER"]) / template_name
        if not template_path.is_file():
            return jsonify({"error": "Template not found."}), 400

    shapes = data.get("shapes", [])
    if not isinstance(shapes, list) or len(shapes) > 100:
        return jsonify({"error": "Invalid photo shape settings."}), 400
    overlays = data.get("overlays", [])
    if not isinstance(overlays, list) or len(overlays) > 100:
        return jsonify({"error": "Invalid design overlay settings."}), 400
    for overlay in overlays:
        if not isinstance(overlay, dict) or overlay.get("type") not in {"sticker", "text"}:
            return jsonify({"error": "Invalid design overlay."}), 400
        if overlay["type"] == "sticker" and "base64" not in overlay:
            sticker_name = secure_filename(str(overlay.get("content", "")))
            if not sticker_name or not (Path(app.config["STICKER_FOLDER"]) / sticker_name).is_file():
                return jsonify({"error": "Sticker not found."}), 400
            overlay["path"] = str(Path(app.config["STICKER_FOLDER"]) / sticker_name)

    try:
        copies = int(data.get("copies", settings.get("copies", 1)))
    except (TypeError, ValueError):
        return jsonify({"error": "Copies must be between 1 and 4."}), 400
    if not 1 <= copies <= 4:
        return jsonify({"error": "Copies must be between 1 and 4."}), 400

    output_id = f"{job_id}_{int(time.time() * 1000)}"
    strip_filename = f"{output_id}_strip.jpg"
    pdf_filename = f"{output_id}_print.pdf"
    output_dir = Path(app.config["OUTPUT_FOLDER"])
    create_photostrip(
        [str(job_dir / filename) for filename in selected],
        str(output_dir / strip_filename),
        str(template_path) if template_path else None,
        bg_color=data.get("bg_color", "#ffffff"),
        shapes=shapes,
        overlays_data=overlays,
    )
    create_a4_layout(
        str(output_dir / strip_filename),
        copies,
        str(output_dir / pdf_filename),
    )
    print_warning = None
    if settings.get("auto_print") and hasattr(os, "startfile"):
        try:
            os.startfile(str(output_dir / pdf_filename), "print")
        except OSError as error:
            print_warning = f"Files were generated, but automatic printing failed: {error}"
    return jsonify({
        "success": True,
        "strip_url": f"/outputs/{strip_filename}",
        "pdf_url": f"/outputs/{pdf_filename}",
        "warning": print_warning,
    })


@app.route("/api/portal/sync", methods=["POST"])
def sync_portal():
    if PORTAL_MODE:
        return jsonify({"error": "Cloud sync is only available in operator mode."}), 400
    try:
        pulled = []
        for _ in range(20):
            job_id = pull_remote_job()
            if job_id is None:
                break
            pulled.append(job_id)
        return jsonify({"success": True, "pulled": pulled, "jobs": local_jobs()})
    except (RuntimeError, ValueError, OSError, urllib.error.URLError, urllib.error.HTTPError, json.JSONDecodeError) as error:
        return jsonify({"error": str(error)}), 502


@app.route("/api/portal/invite", methods=["POST"])
def create_upload_invite():
    if PORTAL_MODE:
        return jsonify({"error": "Upload links are created from the operator app."}), 400
    try:
        result = json.loads(portal_request("/api/portal/invites", {}).decode("utf-8"))
        portal_url, _token = portal_connection()
        return jsonify({"success": True, "upload_url": f"{portal_url}{result['upload_path']}"})
    except (
        RuntimeError,
        ValueError,
        KeyError,
        OSError,
        urllib.error.URLError,
        urllib.error.HTTPError,
        json.JSONDecodeError,
    ) as error:
        return jsonify({"error": str(error)}), 502


@app.route("/api/portal/invites", methods=["POST"])
def portal_create_invite():
    auth_error = portal_operator_required()
    if auth_error:
        return auth_error
    token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
    with db_session() as db:
        db.execute(
            "INSERT INTO portal_invites (token_hash, created_at, expires_at) VALUES (?, ?, ?)",
            (token_hash, utc_now(), time.time() + 24 * 60 * 60),
        )
    return jsonify({"upload_path": f"/upload/{token}"})


@app.route("/api/portal/upload", methods=["POST"])
def portal_upload():
    if not portal_is_enabled():
        return jsonify({"error": "Uploads are not enabled on this app."}), 404
    token = request.form.get("invite_token", "")
    token_hash = invite_token_hash(token)
    if not token_hash:
        return jsonify({"error": "A valid private upload link is required."}), 403
    files = request.files.getlist("photos")
    if not files or len(files) > MAX_PORTAL_PHOTOS:
        return jsonify({"error": f"Choose between 1 and {MAX_PORTAL_PHOTOS} images."}), 400

    job_id = uuid.uuid4().hex
    job_dir = Path(app.config["UPLOAD_FOLDER"]) / job_id
    saved = []
    with db_session() as db:
        db.execute("BEGIN IMMEDIATE")
        invite = db.execute(
            "SELECT 1 FROM portal_invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
            (token_hash, time.time()),
        ).fetchone()
        if not invite:
            return jsonify({"error": "This private upload link is invalid or has already been used."}), 403
        job_dir.mkdir(parents=True, exist_ok=False)
        try:
            for index, uploaded_file in enumerate(files, start=1):
                if not uploaded_file.filename:
                    continue
                stored_name = safe_photo_name(uploaded_file.filename, index)
                if stored_name is None:
                    raise ValueError(f"Unsupported image type: {uploaded_file.filename}")
                destination = job_dir / stored_name
                uploaded_file.save(destination)
                if not valid_image_file(destination):
                    raise ValueError(f"Not a readable JPEG, PNG, or WebP image: {uploaded_file.filename}")
                saved.append({
                    "id": uuid.uuid4().hex,
                    "filename": Path(secure_filename(uploaded_file.filename)).name[:150],
                    "stored_name": stored_name,
                    "content_type": uploaded_file.mimetype or "application/octet-stream",
                    "size": destination.stat().st_size,
                })
            if not saved:
                raise ValueError("Choose at least one image.")
            name = "".join(
                character for character in request.form.get("name", "")
                if character.isprintable()
            )[:100].strip() or "Image upload"
            created_at = utc_now()
            db.execute(
                "INSERT INTO portal_jobs (id, name, status, created_at) VALUES (?, ?, 'pending', ?)",
                (job_id, name, created_at),
            )
            db.executemany(
                """
                INSERT INTO portal_photos (id, job_id, filename, stored_name, content_type, size)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                [
                    (photo["id"], job_id, photo["filename"], photo["stored_name"],
                     photo["content_type"], photo["size"])
                    for photo in saved
                ],
            )
            db.execute(
                "UPDATE portal_invites SET used_at = ? WHERE token_hash = ? AND used_at IS NULL",
                (created_at, token_hash),
            )
            return jsonify({"success": True, "job_id": job_id}), 201
        except ValueError as error:
            shutil.rmtree(job_dir, ignore_errors=True)
            return jsonify({"error": str(error)}), 400
        except Exception:
            shutil.rmtree(job_dir, ignore_errors=True)
            raise


@app.route("/api/portal/jobs/claim", methods=["POST"])
def portal_claim_job():
    auth_error = portal_operator_required()
    if auth_error:
        return auth_error
    now = time.time()
    with db_session() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute(
            """
            SELECT * FROM portal_jobs
            WHERE status = 'pending' OR (status = 'claimed' AND lease_until < ?)
            ORDER BY created_at LIMIT 1
            """,
            (now,),
        ).fetchone()
        if not row:
            return jsonify({"job": None})
        db.execute(
            "UPDATE portal_jobs SET status = 'claimed', lease_until = ? WHERE id = ?",
            (now + 300, row["id"]),
        )
        return jsonify({"job": portal_job_payload(db, row)})


@app.route("/api/portal/jobs/<job_id>/photos/<photo_id>")
def portal_download_photo(job_id, photo_id):
    auth_error = portal_operator_required()
    if auth_error:
        return auth_error
    with db_session() as db:
        photo = db.execute(
            "SELECT stored_name FROM portal_photos WHERE id = ? AND job_id = ?",
            (photo_id, job_id),
        ).fetchone()
    if not photo:
        return jsonify({"error": "Photo not found."}), 404
    return send_from_directory(Path(app.config["UPLOAD_FOLDER"]) / job_id, photo["stored_name"])


@app.route("/api/portal/jobs/<job_id>/<action>", methods=["POST"])
def portal_job_action(job_id, action):
    auth_error = portal_operator_required()
    if auth_error:
        return auth_error
    if action not in {"received", "release"}:
        return jsonify({"error": "Unknown job action."}), 404
    with db_session() as db:
        job = db.execute("SELECT status FROM portal_jobs WHERE id = ?", (job_id,)).fetchone()
        if not job:
            return jsonify({"error": "Job not found."}), 404
        if action == "received":
            db.execute(
                "UPDATE portal_jobs SET status = 'received', lease_until = NULL WHERE id = ?",
                (job_id,),
            )
        else:
            db.execute(
                "UPDATE portal_jobs SET status = 'pending', lease_until = NULL WHERE id = ?",
                (job_id,),
            )
    return jsonify({"success": True})


@app.route("/outputs/<path:filename>")
def serve_output(filename):
    return send_from_directory(app.config["OUTPUT_FOLDER"], filename)


if __name__ == "__main__":
    host = "0.0.0.0" if PORTAL_MODE else os.environ.get("OPERATOR_HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "5000"))
    app.run(host=host, port=port, debug=False)
