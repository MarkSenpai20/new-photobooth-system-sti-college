import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

import app as photobooth


class PortalTestCase(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.original_config = photobooth.app.config.copy()
        self.original_database = photobooth.PORTAL_DB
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
        photobooth.PORTAL_DB = self.root / "portal.sqlite3"
        photobooth.init_portal_db()
        self.portal_mode = photobooth.PORTAL_MODE
        photobooth.PORTAL_MODE = True
        self.environment = patch.dict(
            os.environ,
            {
                "PORTAL_OPERATOR_TOKEN": "operator-secret",
                "PORTAL_URL": "https://portal.example",
            },
        )
        self.environment.start()
        self.client = photobooth.app.test_client()

    def tearDown(self):
        self.environment.stop()
        photobooth.PORTAL_MODE = self.portal_mode
        photobooth.app.config.update(self.original_config)
        photobooth.PORTAL_DB = self.original_database
        self.temporary_directory.cleanup()

    @staticmethod
    def png_bytes():
        image = Image.new("RGB", (20, 20), "red")
        result = io.BytesIO()
        image.save(result, format="PNG")
        result.seek(0)
        return result

    def test_private_invite_is_one_use_and_claimed_by_operator(self):
        headers = {"Authorization": "Bearer operator-secret"}
        unauthorized_invite = self.client.post("/api/portal/invites", json={})
        self.assertEqual(unauthorized_invite.status_code, 401)
        invite = self.client.post("/api/portal/invites", json={}, headers=headers).get_json()
        token = invite["upload_path"].rsplit("/", 1)[-1]
        self.assertEqual(self.client.get("/upload").status_code, 200)
        self.assertEqual(self.client.get(invite["upload_path"]).status_code, 200)

        uploaded = self.client.post(
            "/api/portal/upload",
            data={
                "invite_token": token,
                "name": "STI Group",
                "photos": [
                    (self.png_bytes(), "portrait.png"),
                    (self.png_bytes(), "second.png"),
                ],
            },
            content_type="multipart/form-data",
        )
        self.assertEqual(uploaded.status_code, 201)
        repeated_upload = self.client.post(
            "/api/portal/upload",
            data={"invite_token": token, "photos": (self.png_bytes(), "again.png")},
            content_type="multipart/form-data",
        )
        self.assertEqual(repeated_upload.status_code, 403)

        unauthorized = self.client.post("/api/portal/jobs/claim", json={})
        self.assertEqual(unauthorized.status_code, 401)

        claim = self.client.post("/api/portal/jobs/claim", json={}, headers=headers)
        payload = claim.get_json()["job"]
        self.assertEqual(payload["name"], "STI Group")
        self.assertEqual(len(payload["photos"]), 2)

        photo = payload["photos"][0]
        download = self.client.get(
            f"/api/portal/jobs/{payload['id']}/photos/{photo['id']}",
            headers=headers,
        )
        self.assertEqual(download.status_code, 200)
        self.assertTrue(download.data.startswith(b"\x89PNG"))
        download.close()

        received = self.client.post(
            f"/api/portal/jobs/{payload['id']}/received",
            json={},
            headers=headers,
        )
        self.assertEqual(received.status_code, 200)
        self.assertTrue((Path(photobooth.app.config["UPLOAD_FOLDER"]) / payload["id"] / "photo-001.png").exists())
        retained = self.client.get(
            f"/api/portal/jobs/{payload['id']}/photos/{photo['id']}",
            headers=headers,
        )
        self.assertEqual(retained.status_code, 200)
        retained.close()
        self.assertIsNone(self.client.post("/api/portal/jobs/claim", json={}, headers=headers).get_json()["job"])

    def test_layout_config_rejects_points_outside_template(self):
        photobooth.PORTAL_MODE = False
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

    def test_portal_does_not_expose_operator_pages_or_apis(self):
        self.assertEqual(self.client.get("/admin").status_code, 404)
        self.assertEqual(self.client.get("/api/jobs").status_code, 404)
        self.assertEqual(self.client.post("/api/settings", json={}).status_code, 404)

    def test_operator_sync_pulls_files_without_deleting_portal_copy(self):
        photobooth.PORTAL_MODE = False
        job_id = "4be6f5ea2bdb4f079fb021d3ec984732"
        photo_id = "01e6f5ea2bdb4f079fb021d3ec984733"
        remote_job = {
            "id": job_id,
            "name": "Remote Group",
            "created_at": "2026-01-01T10:00:00+00:00",
            "photos": [{"id": photo_id, "filename": "portrait.png"}],
        }

        claimed = False

        def fake_portal_request(path, data=None, method=None):
            nonlocal claimed
            if path.endswith("/claim"):
                if claimed:
                    return b'{"job": null}'
                claimed = True
                return json.dumps({"job": remote_job}).encode()
            return b'{"success": true}'

        def fake_portal_download(_path, destination):
            destination.write_bytes(self.png_bytes().read())

        with patch.object(photobooth, "portal_request", side_effect=fake_portal_request), patch.object(
            photobooth, "portal_download", side_effect=fake_portal_download
        ) as download:
            response = self.client.post("/api/portal/sync")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["pulled"], [job_id])
        self.assertEqual(download.call_count, 1)
        local_job = self.client.get("/api/jobs").get_json()["jobs"][0]
        self.assertEqual(local_job["name"], "Remote Group")
        self.assertTrue((Path(photobooth.app.config["UPLOAD_FOLDER"]) / job_id / "photo-001.png").exists())

    def test_operator_generates_print_files_from_uploaded_images(self):
        photobooth.PORTAL_MODE = False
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
            self.assertTrue(preview_file.is_file())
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
