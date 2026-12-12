import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

import app as photobooth


class OperatorTestCase(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.original_config = photobooth.app.config.copy()
        photobooth.app.config.update(
            TESTING=True,
            DATA_DIR=str(self.root),
            UPLOAD_FOLDER=str(self.root / "uploads"),
            OUTPUT_FOLDER=str(self.root / "outputs"),
            TEMPLATE_FOLDER=str(self.root / "templates"),
            STICKER_FOLDER=str(self.root / "stickers"),
        )
        for folder in ("UPLOAD_FOLDER", "OUTPUT_FOLDER", "TEMPLATE_FOLDER", "STICKER_FOLDER"):
            Path(photobooth.app.config[folder]).mkdir(parents=True, exist_ok=True)
        self.environment = patch.dict(
            os.environ,
            {
                "PORTAL_OPERATOR_TOKEN": "operator-secret",
                "PORTAL_URL": "https://worker.example",
            },
        )
        self.environment.start()
        self.client = photobooth.app.test_client()

    def tearDown(self):
        self.environment.stop()
        photobooth.app.config.update(self.original_config)
        self.temporary_directory.cleanup()

    @staticmethod
    def png_bytes():
        image = Image.new("RGB", (20, 20), "red")
        result = io.BytesIO()
        image.save(result, format="PNG")
        result.seek(0)
        return result

    def test_operator_sync_pulls_files_then_acknowledges_manifest(self):
        job_id = "4be6f5ea2bdb4f079fb021d3ec984732"
        remote_job = {
            "id": job_id,
            "name": "Remote Group",
            "created_at": "2026-01-01T10:00:00+00:00",
            "photos": [{"filename": "portrait.png", "size": 20}],
        }
        calls = []

        def fake_portal_request(path, data=None, method=None):
            calls.append((path, method))
            if path == "/api/operator/jobs":
                return json.dumps({"jobs": [remote_job]}).encode()
            return b'{"success": true}'

        def fake_portal_download(path, destination):
            self.assertEqual(path, f"/api/operator/jobs/{job_id}/photos/0")
            destination.write_bytes(self.png_bytes().read())

        with patch.object(photobooth, "portal_request", side_effect=fake_portal_request), patch.object(
            photobooth, "portal_download", side_effect=fake_portal_download
        ):
            response = self.client.post("/api/portal/sync")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["pulled"], [job_id])
        self.assertIn((f"/api/operator/jobs/{job_id}/received", None), calls)
        local_job = self.client.get("/api/jobs").get_json()["jobs"][0]
        self.assertEqual(local_job["name"], "Remote Group")
        self.assertEqual(local_job["source"], "cloudflare-r2")
        self.assertTrue((Path(photobooth.app.config["UPLOAD_FOLDER"]) / job_id / "photo-001.png").exists())

    def test_existing_local_job_is_acknowledged_without_downloading_again(self):
        job_id = "4be6f5ea2bdb4f079fb021d3ec984732"
        local_dir = Path(photobooth.app.config["UPLOAD_FOLDER"]) / job_id
        local_dir.mkdir()
        (local_dir / "job.json").write_text(json.dumps({
            "id": job_id,
            "name": "Already pulled",
            "created_at": "2026-01-01T10:00:00+00:00",
            "photos": [],
        }))
        calls = []

        def fake_portal_request(path, data=None, method=None):
            calls.append(path)
            if path == "/api/operator/jobs":
                return json.dumps({"jobs": [{
                    "id": job_id, "name": "Already pulled",
                    "created_at": "2026-01-01T10:00:00+00:00", "photos": []
                }]}).encode()
            return b'{"success": true}'

        with patch.object(photobooth, "portal_request", side_effect=fake_portal_request), patch.object(
            photobooth, "portal_download"
        ) as download:
            response = self.client.post("/api/portal/sync")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["pulled"], [])
        self.assertIn(f"/api/operator/jobs/{job_id}/received", calls)
        download.assert_not_called()

    def test_operator_invite_link_uses_worker_url(self):
        with patch.object(
            photobooth,
            "portal_request",
            return_value=json.dumps({"upload_url": "https://mark.github.io/booth/?invite=token"}).encode(),
        ) as worker_request:
            response = self.client.post("/api/portal/invite")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["upload_url"], "https://mark.github.io/booth/?invite=token")
        worker_request.assert_called_once_with("/api/operator/invites", {})

    def test_legacy_hosted_upload_endpoints_are_removed(self):
        self.assertEqual(self.client.get("/upload").status_code, 404)
        self.assertEqual(self.client.post("/api/portal/upload").status_code, 404)

    def test_layout_config_rejects_points_outside_template(self):
        template_path = Path(photobooth.app.config["TEMPLATE_FOLDER"]) / "layout.png"
        Image.new("RGBA", (100, 100), (0, 0, 0, 0)).save(template_path)
        invalid = self.client.post(
            "/api/templates/layout.png/config",
            json={"slots": [{"shape": "rect", "points": [
                {"x": 0, "y": 0}, {"x": 120, "y": 0}, {"x": 50, "y": 50}
            ]}]},
        )
        self.assertEqual(invalid.status_code, 400)

        valid = self.client.post(
            "/api/templates/layout.png/config",
            json={"slots": [{"shape": "rect", "points": [
                {"x": 0, "y": 0}, {"x": 100, "y": 0}, {"x": 50, "y": 100}
            ]}]},
        )
        self.assertEqual(valid.status_code, 200)

    def test_operator_generates_preview_and_print_files_from_local_images(self):
        with patch.object(
            photobooth,
            "load_settings",
            return_value={"active_template": None, "auto_print": False, "copies": 1},
        ):
            uploaded = self.client.post(
                "/api/jobs",
                data={"name": "Local job", "photos": (self.png_bytes(), "portrait.png")},
                content_type="multipart/form-data",
            )
            job = uploaded.get_json()["job"]
            template = Path(photobooth.app.config["TEMPLATE_FOLDER"]) / "preview.png"
            Image.new("RGBA", (300, 900), (0, 0, 0, 0)).save(template)
            preview = self.client.post(
                f"/api/jobs/{job['id']}/preview",
                json={
                    "selected_photos": job["photos"],
                    "template": "preview.png",
                    "slots": [{"shape": "rect", "points": [
                        {"x": 20, "y": 20}, {"x": 280, "y": 20},
                        {"x": 280, "y": 880}, {"x": 20, "y": 880}
                    ]}],
                },
            )
            self.assertEqual(preview.status_code, 200)
            preview_file = Path(photobooth.app.config["OUTPUT_FOLDER"]) / preview.get_json()["preview_url"].split("/")[-1]
            with Image.open(preview_file) as preview_image:
                self.assertEqual(preview_image.size, (300, 900))

            generated = self.client.post(
                f"/api/jobs/{job['id']}/generate",
                json={"selected_photos": job["photos"], "copies": 1},
            )

        self.assertEqual(generated.status_code, 200)
        result = generated.get_json()
        self.assertTrue((Path(photobooth.app.config["OUTPUT_FOLDER"]) / result["strip_url"].split("/")[-1]).is_file())
        self.assertTrue((Path(photobooth.app.config["OUTPUT_FOLDER"]) / result["pdf_url"].split("/")[-1]).is_file())


if __name__ == "__main__":
    unittest.main()
