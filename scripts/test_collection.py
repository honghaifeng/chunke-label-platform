"""XR方言留声机采集接口端到端回归，使用临时数据库和临时媒体目录。"""
import io
import math
import os
import shutil
import struct
import sys
import tempfile
import wave
import zipfile
from xml.sax.saxutils import escape

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.chdir(ROOT)

import app.db as d

TEMP_DIR = tempfile.mkdtemp(prefix="collection-test-", dir=os.path.join(ROOT, "data", "tmp"))
DB_PATH = os.path.join(TEMP_DIR, "test.db")
source = d.connect()
source.execute("PRAGMA wal_checkpoint(FULL)")
source.close()
shutil.copy(os.path.join(ROOT, "data", "chunke.db"), DB_PATH)
d.DB_PATH = DB_PATH
d.init_db()

import app.collection as collection
d.MEDIA_DIR = os.path.join(TEMP_DIR, "media")
collection.COLLECTION_DIR = os.path.join(d.MEDIA_DIR, "collection")

from fastapi.testclient import TestClient
from app.main import app

fails = []


def check(name, condition, detail=""):
    print(("PASS " if condition else "FAIL ") + name + (f" :: {detail}" if detail and not condition else ""))
    if not condition:
        fails.append(name)


def wav_bytes(duration=2.5, sample_rate=16000, frequency=440, silence_ms=150):
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        silence = b"\x00\x00" * int(sample_rate * silence_ms / 1000)
        samples = []
        for index in range(int(sample_rate * duration)):
            value = int(12000 * math.sin(2 * math.pi * frequency * index / sample_rate))
            samples.append(struct.pack("<h", value))
        wav.writeframes(silence + b"".join(samples) + silence)
    return output.getvalue()


def package_bytes():
    headers = ["audio_id", "audio_path", "duration", "start_time", "end_time", "raw_transcript", "transcript",
               "standardized_text", "speaker_id", "conversation_id", "language", "gender", "age", "省级", "噪音场景", "entity"]

    def cell(column, row, value, numeric=False):
        if numeric:
            return f'<c r="{column}{row}"><v>{value}</v></c>'
        return f'<c r="{column}{row}" t="inlineStr"><is><t>{escape(str(value))}</t></is></c>'

    items = [("方言原文甲", "普通话甲", 2.25, "实体甲"), ("方言原文乙", "普通话乙", 5.5, "")]
    rows = ['<row r="1">' + "".join(cell(chr(65 + index), 1, value) for index, value in enumerate(headers)) + "</row>"]
    records = []
    for index, (raw, standard, duration, entity) in enumerate(items, 2):
        values = ["", "", duration, "", "", raw, raw, standard, "", "", "西南官话", "", "", "湖北省宜昌市兴山县", "", entity]
        rows.append(f'<row r="{index}">' + "".join(
            cell(chr(65 + cell_index), index, value, numeric=cell_index == 2)
            for cell_index, value in enumerate(values)) + "</row>")
        segment = {"segment_id": None, "start_time": None, "end_time": None, "raw_transcript": raw,
                   "transcript": raw, "standardized_text": standard,
                   "extra_info": {"language": "西南官话", "gender": "", "area": "", "age": None,
                                  "省级": "湖北省", "地级": "宜昌市", "区/县级": "兴山县", "噪音场景": ""}}
        records.append({"audio_id": "", "audio_path": "", "duration": None, "segments": [segment]})
    sheet = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
             '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
             + "".join(rows) + "</sheetData></worksheet>")
    workbook = io.BytesIO()
    with zipfile.ZipFile(workbook, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("xl/worksheets/sheet1.xml", sheet)
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("试录/宜昌/兴山县/语料.xlsx", workbook.getvalue())
        archive.writestr("试录/宜昌/兴山县/metadata.jsonl",
                         "".join(__import__("json").dumps(record, ensure_ascii=False) + "\n" for record in records))
    return output.getvalue()


def login(client, username):
    response = client.post("/api/collection/auth/login", json={"username": username, "password": "chunke123"})
    check(f"login {username}", response.status_code == 200, response.text[:300])
    return response.json()["accessToken"]


def upload(client, token, task_id, local_id, content):
    return client.post(
        "/api/collection/recordings",
        headers={"Authorization": f"Bearer {token}"},
        data={"task_id": str(task_id), "local_id": local_id, "device_info": '{"model":"回归测试"}'},
        files={"file": ("recording.wav", content, "audio/wav")},
    )


try:
    with TestClient(app) as client:
        check("unauthorized overview rejected", client.get("/api/collection/overview").status_code == 401)
        guest_tasks = client.get("/api/collection/public/tasks")
        check("guest public tasks readable", guest_tasks.status_code == 200 and isinstance(guest_tasks.json()["items"], list), guest_tasks.text[:300])
        guest_batches = client.get("/api/collection/public/batches")
        check("guest public batches readable", guest_batches.status_code == 200 and isinstance(guest_batches.json()["items"], list), guest_batches.text[:300])
        bad_login = client.post("/api/collection/auth/login", json={"username": "wangmin", "password": "wrong"})
        check("bad login rejected", bad_login.status_code == 401)
        token = login(client, "wangmin")
        headers = {"Authorization": f"Bearer {token}"}

        response = client.get("/api/collection/overview", headers=headers)
        check("overview", response.status_code == 200 and response.json()["stats"]["totalTasks"] >= 8, response.text[:300])
        check("demo speaker qualified", response.json()["profile"]["qualificationStatus"] == "approved")

        response = client.get("/api/collection/tasks?status=all", headers=headers)
        tasks = response.json()["items"]
        check("task list", response.status_code == 200 and len(tasks) >= 8, response.text[:300])
        task_ids = [task["id"] for task in tasks]

        admin_token = login(client, "admin")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}
        speaker_id = d.row("SELECT id FROM users WHERE username='wangmin'")["id"]
        publish_denied = client.post("/api/collection/admin/tasks", json={"userId": speaker_id, "promptText": "越权语料"}, headers=headers)
        check("speaker cannot publish tasks", publish_denied.status_code == 403)
        speakers = client.get("/api/collection/admin/speakers", headers=admin_headers)
        check("admin speaker directory", speakers.status_code == 200
              and any(item["id"] == speaker_id for item in speakers.json()["items"]), speakers.text[:300])
        published = client.post("/api/collection/admin/tasks", headers=admin_headers, json={
            "userId": speaker_id, "dialect": "吴语", "province": "上海市", "city": "上海市", "district": "青浦区",
            "scenario": "回归测试", "recommendedSeconds": 15,
            "tasks": [{"promptText": "回归发布语料A"}, {"promptText": "回归发布语料B"}],
        })
        check("admin batch publish", published.status_code == 200 and published.json()["count"] == 2, published.text[:400])
        published_ids = [item["id"] for item in published.json()["items"]]
        public_published = client.post("/api/collection/admin/tasks", headers=admin_headers, json={
            "assignmentMode": "public", "dialect": "吴语", "district": "青浦区",
            "tasks": [{"promptText": "公开采集回归语料"}],
        })
        check("admin publishes public task", public_published.status_code == 200
              and public_published.json()["items"][0]["claimable"], public_published.text[:400])
        public_task_id = public_published.json()["items"][0]["id"]
        public_token = login(client, "liqiang")
        public_headers = {"Authorization": f"Bearer {public_token}"}
        client.put("/api/collection/profile", json={
            "gender": "", "ageGroup": "", "province": "", "city": "", "district": "", "dialect": "",
            "consentGiven": True,
        }, headers=public_headers)
        incomplete_claim = client.post(f"/api/collection/tasks/{public_task_id}/claim", headers=public_headers)
        check("claim blocked until required profile complete", incomplete_claim.status_code == 403
              and "性别" in incomplete_claim.json()["detail"], incomplete_claim.text[:300])
        client.put("/api/collection/profile", json={
            "gender": "female", "ageGroup": "young", "province": "上海市", "city": "上海市",
            "district": "青浦区", "dialect": "吴语", "consentGiven": True,
        }, headers=public_headers)
        hall = client.get("/api/collection/tasks?scope=hall", headers=public_headers)
        check("public task hall", hall.status_code == 200
              and any(item["id"] == public_task_id for item in hall.json()["items"]), hall.text[:400])
        claimed = client.post(f"/api/collection/tasks/{public_task_id}/claim", headers=public_headers)
        check("claim public task", claimed.status_code == 200 and not claimed.json()["task"]["claimable"], claimed.text[:400])
        conflict = client.post(f"/api/collection/tasks/{public_task_id}/claim", headers=headers)
        check("public task cannot be claimed twice", conflict.status_code == 409)
        public_upload = upload(client, public_token, public_task_id, "rec_test_public", wav_bytes(frequency=990))
        check("uncertified wechat user can submit public recording",
              public_upload.status_code == 200 and public_upload.json()["task"]["status"] == "submitted", public_upload.text[:400])

        targeted_batch = client.post("/api/collection/admin/batches", headers=admin_headers, json={
            "assignmentMode": "targeted", "userId": speaker_id, "copiesRequired": 1,
            "dialect": "吴语", "title": "定向整套回归",
            "tasks": [{"promptText": "定向批次语料A"}, {"promptText": "定向批次语料B"}],
        })
        check("admin publishes targeted batch", targeted_batch.status_code == 200
              and targeted_batch.json()["assignment"]["progress"]["total"] == 2, targeted_batch.text[:400])
        batch_published = client.post("/api/collection/admin/batches", headers=admin_headers, json={
            "assignmentMode": "public", "copiesRequired": 2, "dialect": "吴语", "title": "公开整套回归",
            "tasks": [{"promptText": "批次语料甲"}, {"promptText": "批次语料乙"}, {"promptText": "批次语料丙"}],
        })
        check("admin publishes multi-copy batch", batch_published.status_code == 200
              and batch_published.json()["batch"]["targetRecordings"] == 6, batch_published.text[:400])
        batch_id = batch_published.json()["batch"]["id"]
        batch_hall = client.get("/api/collection/batches", headers=public_headers)
        check("public batch hall", batch_hall.status_code == 200
              and any(item["id"] == batch_id and item["remainingSeats"] == 2 for item in batch_hall.json()["items"]),
              batch_hall.text[:400])
        first_claim = client.post(f"/api/collection/batches/{batch_id}/claim", headers=public_headers)
        second_claim = client.post(f"/api/collection/batches/{batch_id}/claim", headers=headers)
        check("two speakers claim whole batch", first_claim.status_code == 200 and second_claim.status_code == 200
              and first_claim.json()["assignment"]["progress"]["total"] == 3
              and second_claim.json()["assignment"]["progress"]["total"] == 3,
              first_claim.text[:300] + second_claim.text[:300])
        first_assignment = first_claim.json()["assignment"]
        second_assignment = second_claim.json()["assignment"]
        repeated_claim = client.post(f"/api/collection/batches/{batch_id}/claim", headers=public_headers)
        check("batch claim is idempotent", repeated_claim.status_code == 200
              and repeated_claim.json()["assignment"]["assignmentId"] == first_assignment["assignmentId"]
              and not repeated_claim.json()["created"])
        first_detail = client.get(f"/api/collection/assignments/{first_assignment['assignmentId']}", headers=public_headers)
        check("assignment contains ordered scripts", first_detail.status_code == 200
              and [task["itemPosition"] for task in first_detail.json()["assignment"]["tasks"]] == [1, 2, 3])
        isolated_batch_task = client.get(
            f"/api/collection/tasks/{first_detail.json()['assignment']['tasks'][0]['id']}", headers=headers)
        check("batch task belongs to claiming speaker", isolated_batch_task.status_code == 404)
        initial_admin_detail = client.get(f"/api/collection/admin/batches/{batch_id}", headers=admin_headers)
        check("batch seats and per-script targets", initial_admin_detail.status_code == 200
              and initial_admin_detail.json()["batch"]["remainingSeats"] == 0
              and all(item["targetCount"] == 2 and item["approvedCount"] == 0
                      for item in initial_admin_detail.json()["batch"]["items"]))
        client.put("/api/collection/profile", json={
            "gender": "male", "ageGroup": "middle", "province": "上海市", "city": "上海市",
            "district": "青浦区", "dialect": "吴语", "consentGiven": True,
        }, headers=admin_headers)
        seat_full = client.post(f"/api/collection/batches/{batch_id}/claim", headers=admin_headers)
        check("batch cannot exceed copy seats", seat_full.status_code == 409, seat_full.text[:300])

        batch_recordings = [[], []]
        for owner_index, (owner_token, assignment) in enumerate(((public_token, first_assignment), (token, second_assignment))):
            detail = client.get(f"/api/collection/assignments/{assignment['assignmentId']}",
                                headers={"Authorization": f"Bearer {owner_token}"}).json()["assignment"]
            for item_index, batch_task in enumerate(detail["tasks"]):
                response = upload(client, owner_token, batch_task["id"], f"rec_batch_{owner_index}_{item_index}",
                                  wav_bytes(frequency=1100 + owner_index * 200 + item_index * 20))
                if response.status_code == 200 and response.json()["task"]["status"] == "submitted":
                    batch_recordings[owner_index].append(response.json()["recording"]["id"])
            submitted_detail = client.get(f"/api/collection/assignments/{assignment['assignmentId']}",
                                          headers={"Authorization": f"Bearer {owner_token}"}).json()["assignment"]
            check(f"whole assignment {owner_index + 1} submitted", submitted_detail["status"] == "submitted"
                  and submitted_detail["nextTaskId"] is None)
        check("all batch recordings uploaded", [len(items) for items in batch_recordings] == [3, 3])
        reviewing_batch = client.get(f"/api/collection/admin/batches/{batch_id}", headers=admin_headers).json()["batch"]
        check("submitted batch shows quality review state", reviewing_batch["status"] == "open"
              and reviewing_batch["statusLabel"] == "质检中")
        for recording_id in batch_recordings[0]:
            client.post(f"/api/collection/admin/recordings/{recording_id}/review",
                        json={"result": "approved"}, headers=admin_headers)
        half_done = client.get(f"/api/collection/admin/batches/{batch_id}", headers=admin_headers).json()["batch"]
        check("batch incomplete until every script reaches target", half_done["status"] == "open"
              and half_done["approvedRecordings"] == 3
              and all(item["approvedCount"] == 1 for item in half_done["items"]))
        for recording_id in batch_recordings[1]:
            client.post(f"/api/collection/admin/recordings/{recording_id}/review",
                        json={"result": "approved"}, headers=admin_headers)
        completed = client.get(f"/api/collection/admin/batches/{batch_id}", headers=admin_headers).json()["batch"]
        check("batch auto-completes at per-script approved targets", completed["status"] == "completed"
              and completed["approvedRecordings"] == 6 and completed["completionPercent"] == 100
              and all(item["approvedCount"] == 2 and item["completed"] for item in completed["items"]))
        completed_assignment = client.get(f"/api/collection/assignments/{first_assignment['assignmentId']}",
                                          headers=public_headers).json()["assignment"]
        check("personal assignment completes after approval", completed_assignment["status"] == "approved"
              and completed_assignment["assignmentStatus"] == "completed"
              and completed_assignment["progress"]["approved"] == 3)
        completed_hall = client.get("/api/collection/batches", headers=public_headers).json()["items"]
        check("completed batch leaves public hall", all(item["id"] != batch_id for item in completed_hall))

        package = package_bytes()
        imported_response = client.post("/api/collection/admin/imports", headers=admin_headers,
                                        files={"file": ("甲方试录.zip", package, "application/zip")})
        check("archive recognized into regional draft", imported_response.status_code == 200
              and imported_response.json()["import"]["groupCount"] == 1
              and imported_response.json()["import"]["itemCount"] == 2, imported_response.text[:400])
        imported = imported_response.json()["import"]
        import_id = imported["id"]
        group_id = imported["groups"][0]["groupId"]
        repeated_import = client.post("/api/collection/admin/imports", headers=admin_headers,
                                      files={"file": ("甲方试录.zip", package, "application/zip")})
        check("archive import idempotent", repeated_import.status_code == 200
              and repeated_import.json()["idempotent"] and repeated_import.json()["import"]["id"] == import_id)
        export_early = client.get(f"/api/collection/admin/imports/{import_id}/export", headers=admin_headers)
        check("delivery requires approved audio", export_early.status_code == 409)
        imported_published = client.post(f"/api/collection/admin/imports/{import_id}/publish", headers=admin_headers, json={
            "assignmentMode": "targeted", "groups": [{"groupId": group_id, "copiesRequired": 1, "userId": speaker_id}],
        })
        check("regional draft published with source metadata", imported_published.status_code == 200
              and imported_published.json()["items"][0]["sourceImportId"] == import_id
              and imported_published.json()["items"][0]["targetRecordings"] == 2, imported_published.text[:400])
        import_batch_id = imported_published.json()["items"][0]["id"]
        import_batch_detail = client.get(f"/api/collection/admin/batches/{import_batch_id}", headers=admin_headers).json()["batch"]
        check("reference duration and entity preserved", [item["referenceSeconds"] for item in import_batch_detail["items"]] == [2.25, 5.5]
              and import_batch_detail["items"][0]["entity"] == "实体甲")
        import_assignment = next(item for item in client.get("/api/collection/assignments", headers=headers).json()["items"]
                                 if item["sourceImportId"] == import_id)
        import_tasks = client.get(f"/api/collection/assignments/{import_assignment['assignmentId']}", headers=headers).json()["assignment"]["tasks"]
        check("import creates whole personal assignment", len(import_tasks) == 2
              and [task["recommendedSeconds"] for task in import_tasks] == [2.25, 5.5])
        import_recording_ids = []
        for index, import_task in enumerate(import_tasks):
            response = upload(client, token, import_task["id"], f"rec_import_test_{index}", wav_bytes(frequency=1700 + index * 50))
            check(f"import recording {index + 1} uploaded", response.status_code == 200
                  and response.json()["task"]["status"] == "submitted", response.text[:300])
            import_recording_ids.append(response.json()["recording"]["id"])
        stored_paths = d.rows("SELECT file_path FROM collection_recordings WHERE task_id IN (?,?)",
                              (import_tasks[0]["id"], import_tasks[1]["id"]))
        check("import recordings stored by source package", len(stored_paths) == 2
              and all("/imports/" in item["file_path"] and "/collected/" in item["file_path"] for item in stored_paths))
        for recording_id in import_recording_ids:
            client.post(f"/api/collection/admin/recordings/{recording_id}/review",
                        json={"result": "approved"}, headers=admin_headers)
        import_completed = client.get(f"/api/collection/admin/batches/{import_batch_id}", headers=admin_headers).json()["batch"]
        check("import batch completes from approved recordings", import_completed["status"] == "completed"
              and import_completed["approvedRecordings"] == 2)
        vendor_published = client.post(f"/api/collection/admin/batches/{import_batch_id}/publish-vendor",
                                       headers=admin_headers, json={})
        check("completed batch publishes to vendor platform", vendor_published.status_code == 200
              and vendor_published.json()["taskCount"] == 2, vendor_published.text[:400])
        vendor_project_id = vendor_published.json()["projectId"]
        vendor_delivery_id = vendor_published.json()["deliveryBatchId"]
        vendor_repeat = client.post(f"/api/collection/admin/batches/{import_batch_id}/publish-vendor",
                                    headers=admin_headers, json={})
        check("vendor publish idempotent", vendor_repeat.status_code == 200 and vendor_repeat.json()["idempotent"]
              and vendor_repeat.json()["projectId"] == vendor_project_id
              and vendor_repeat.json()["deliveryBatchId"] == vendor_delivery_id)
        client.post("/api/login", json={"username": "admin", "password": "chunke123"})
        vendor_tasks = client.get(f"/api/vendor/projects/{vendor_project_id}/tasks")
        check("collection approval creates pending annotation tasks", vendor_tasks.status_code == 200
              and len(vendor_tasks.json()["tasks"]) == 2
              and all(task["status"] == "pending" and task["externalId"]
                      and not task["assignee"] and not task["reviewer"] for task in vendor_tasks.json()["tasks"]),
              vendor_tasks.text[:400])
        metadata = vendor_tasks.json()["tasks"][0]
        check("vendor task exposes collection metadata", metadata["recordingDevice"] == "回归测试"
              and metadata["speakerGender"] == "女" and metadata["speakerAge"] == "青年"
              and "上海市" in metadata["speakerCity"] and metadata["topic"])
        vendor_audio = client.get(metadata["mediaUrl"])
        check("vendor player can read nested collection audio", vendor_audio.status_code == 200
              and vendor_audio.content[:4] == b"RIFF" and len(vendor_audio.content) > 1000,
              f"{metadata['mediaUrl']} · {vendor_audio.status_code} · {vendor_audio.text[:200]}")
        external_project_members = d.row(
            "SELECT COUNT(*) count FROM project_members WHERE user_id IN"
            " (SELECT id FROM users WHERE user_source='external')")["count"]
        check("external speakers denied internal project membership", external_project_members == 0)
        d.execute(
            "INSERT INTO users(username,name,password_hash,platform_role,status,tenant_id,created_at,user_source,org_id)"
            " VALUES('wx_test','外部测试员',?,'annotator','active',NULL,?,'external',"
            " (SELECT id FROM orgs WHERE code='external-speakers'))",
            (d.hash_password(d.DEFAULT_PASSWORD), d.now()),
        )
        internal_members = client.get("/api/vendor/org/members?scope=internal").json()["members"]
        external_members = client.get("/api/vendor/org/members?scope=external").json()["members"]
        check("internal and external member directories isolated", all(item["source"] == "internal" for item in internal_members)
              and all(item["source"] == "external" for item in external_members)
              and any(item["account"] == "wx_test" for item in external_members))
        client.post("/api/login", json={"username": "liuxiao", "password": "chunke123"})
        manager_external = client.get("/api/vendor/org/members?scope=external").json()["members"]
        check("project manager can view external group", any(item["account"] == "wx_test" for item in manager_external))
        client.post("/api/login", json={"username": "admin", "password": "chunke123"})
        vendor_task_id = vendor_tasks.json()["tasks"][0]["id"]
        vendor_annotation = client.get(f"/api/vendor/tasks/{vendor_task_id}/annotation")
        check("collection transcript is an unreviewed annotation draft", vendor_annotation.status_code == 200
              and len(vendor_annotation.json()["segments"]) == 1
              and vendor_annotation.json()["annotation"]["status"] == "draft"
              and vendor_annotation.json()["segments"][0]["status"] == "pending"
              and vendor_annotation.json()["segments"][0]["text"], vendor_annotation.text[:400])
        collection_qc_records = d.row("SELECT COUNT(*) count FROM qc_records WHERE task_id=?", (vendor_task_id,))["count"]
        check("collection approval does not create annotation QC", collection_qc_records == 0)
        vendor_deliveries = client.get(f"/api/vendor/projects/{vendor_project_id}/deliveries")
        check("vendor delivery batch linked", vendor_deliveries.status_code == 200
              and any(item["id"] == vendor_delivery_id for item in vendor_deliveries.json()["batches"]),
              vendor_deliveries.text[:400])
        d.execute("INSERT OR IGNORE INTO project_members(project_id,user_id,project_role) VALUES(?,?,'annotator')",
                  (vendor_project_id, speaker_id))
        client.post("/api/login", json={"username": "wangmin", "password": "chunke123"})
        claimed = client.post(f"/api/vendor/tasks/{vendor_task_id}/claim")
        check("assigned annotator can claim imported audio", claimed.status_code == 200
              and claimed.json()["task"]["status"] == "annotating"
              and claimed.json()["task"]["assignee"]["id"] == speaker_id, claimed.text[:400])
        saved = client.put(f"/api/vendor/tasks/{vendor_task_id}/annotation",
                           json={"segments": vendor_annotation.json()["segments"]})
        check("annotator can edit imported transcript draft", saved.status_code == 200, saved.text[:400])
        client.post("/api/login", json={"username": "admin", "password": "chunke123"})
        exported = client.get(f"/api/collection/admin/imports/{import_id}/export", headers=admin_headers)
        check("delivery zip exported", exported.status_code == 200, exported.text[:300])
        with zipfile.ZipFile(io.BytesIO(exported.content)) as delivery:
            names = delivery.namelist()
            check("delivery contains audio and original formats", len([name for name in names if name.endswith(".wav")]) == 2
                  and len([name for name in names if name.endswith(".xlsx")]) == 1
                  and len([name for name in names if name.endswith(".jsonl")]) == 1)
            jsonl_name = next(name for name in names if name.endswith(".jsonl"))
            delivered_records = [__import__("json").loads(line) for line in delivery.read(jsonl_name).decode().splitlines() if line.strip()]
            check("delivery metadata filled from real audio", len(delivered_records) == 2
                  and all(item["audio_id"] and item["audio_path"] and item["duration"] > 2 for item in delivered_records)
                  and all(item["segments"][0]["end_time"] == item["duration"] for item in delivered_records))
            xlsx_name = next(name for name in names if name.endswith(".xlsx"))
            with zipfile.ZipFile(io.BytesIO(delivery.read(xlsx_name))) as workbook:
                sheet = workbook.read("xl/worksheets/sheet1.xml").decode()
                check("delivery xlsx rows and entity preserved", sheet.count("<row") == 3
                      and "实体甲" in sheet and "SPK" in sheet and "<v>2.8</v>" in sheet)
        republished = client.post(f"/api/collection/admin/imports/{import_id}/publish", headers=admin_headers, json={
            "assignmentMode": "targeted", "groups": [{"groupId": group_id, "copiesRequired": 1, "userId": speaker_id}],
        })
        check("same import can publish another round", republished.status_code == 200
              and republished.json()["items"][0]["id"] != import_batch_id
              and republished.json()["items"][0]["batchNo"].endswith("-R02")
              and "第2轮" in republished.json()["items"][0]["title"], republished.text[:400])
        first_round = client.get(f"/api/collection/admin/batches/{import_batch_id}", headers=admin_headers).json()["batch"]
        check("republish preserves historical batch", first_round["status"] == "completed"
              and first_round["approvedRecordings"] == 2)
        release_items = client.get("/api/collection/admin/releases", headers=admin_headers).json()["items"]
        import_releases = [item for item in release_items if item["sourceImportId"] == import_id]
        check("every publish round has a release record", len(import_releases) == 2
              and {item["releaseNo"].rsplit("-", 1)[-1] for item in import_releases} == {"R01", "R02"}
              and all(item["createdByName"] and item["createdAt"] for item in import_releases))
        second_release = next(item for item in import_releases if item["releaseNo"].endswith("R02"))
        second_release_detail = client.get(f"/api/collection/admin/releases/{second_release['id']}", headers=admin_headers)
        check("release detail links its batches", second_release_detail.status_code == 200
              and len(second_release_detail.json()["release"]["batches"]) == 1
              and second_release_detail.json()["release"]["batches"][0]["id"] != import_batch_id)
        import_records = client.get("/api/collection/admin/imports", headers=admin_headers).json()["items"]
        imported_record = next(item for item in import_records if item["id"] == import_id)
        check("import archive summarizes all rounds", imported_record["releaseCount"] == 2
              and imported_record["targetRecordings"] == 4 and imported_record["approvedRecordings"] == 2)
        check("manual batches also have release records", any(item["sourceType"] == "manual" and item["releaseNo"]
              for item in release_items))
        public_import = client.post(f"/api/collection/admin/imports/{import_id}/publish", headers=admin_headers, json={
            "assignmentMode": "public", "eligibilityMode": "open",
            "groups": [{"groupId": group_id, "copiesRequired": 2}],
        })
        check("public package allows consented speakers", public_import.status_code == 200
              and public_import.json()["items"][0]["eligibilityMode"] == "open", public_import.text[:400])
        public_batch_id = public_import.json()["items"][0]["id"]
        null_user_id = d.execute(
            "INSERT INTO users(username,name,password_hash,platform_role,status,tenant_id,created_at)"
            " VALUES('nulltenant','空租户用户',?,'annotator','active',NULL,?)",
            (d.hash_password(d.DEFAULT_PASSWORD), d.now()),
        )
        with d.connect() as conn:
            null_assignment_id, _ = collection._create_assignment(
                conn, d.row("SELECT * FROM collection_batches WHERE id=?", (public_batch_id,)), null_user_id)
            conn.commit()
        inherited_tenant = d.row("SELECT tenant_id FROM collection_tasks WHERE assignment_id=? LIMIT 1", (null_assignment_id,))["tenant_id"]
        check("public speaker inherits batch tenant", inherited_tenant == d.row(
            "SELECT tenant_id FROM collection_batches WHERE id=?", (public_batch_id,))["tenant_id"])
        d.execute("DELETE FROM collection_tasks WHERE assignment_id=?", (null_assignment_id,))
        d.execute("DELETE FROM collection_assignments WHERE id=?", (null_assignment_id,))
        d.execute("DELETE FROM users WHERE id=?", (null_user_id,))
        open_hall = client.get("/api/collection/batches", headers=public_headers).json()["items"]
        check("public package visible in hall", any(item["id"] == public_batch_id and item["textCount"] == 2
              and item["remainingSeats"] == 2 for item in open_hall))
        public_package_claim = client.post(f"/api/collection/batches/{public_batch_id}/claim", headers=public_headers)
        check("claim generates whole public package", public_package_claim.status_code == 200
              and public_package_claim.json()["assignment"]["progress"]["total"] == 2, public_package_claim.text[:400])
        public_assignment_id = public_package_claim.json()["assignment"]["assignmentId"]
        public_package_tasks = client.get(f"/api/collection/assignments/{public_assignment_id}", headers=public_headers).json()["assignment"]["tasks"]
        for index, task in enumerate(public_package_tasks):
            response = upload(client, public_token, task["id"], f"rec_bulk_{index}", wav_bytes(frequency=1800 + index * 50))
            check(f"bulk candidate {index + 1} uploaded", response.status_code == 200
                  and response.json()["task"]["status"] == "submitted", response.text[:300])
        bulk_ids = [task["recording"]["id"] for task in client.get(
            f"/api/collection/assignments/{public_assignment_id}", headers=public_headers).json()["assignment"]["tasks"]]
        missing_bulk_comment = client.post("/api/collection/admin/recordings/bulk-review", headers=admin_headers,
                                           json={"ids": bulk_ids, "result": "rejected", "comment": ""})
        check("bulk rejection requires comment", missing_bulk_comment.status_code == 400)
        bulk_rejected = client.post("/api/collection/admin/recordings/bulk-review", headers=admin_headers,
                                    json={"ids": bulk_ids, "result": "rejected", "comment": "批量返修测试意见"})
        check("bulk rejection returns tasks", bulk_rejected.status_code == 200 and bulk_rejected.json()["count"] == 2)
        rejected_tasks = client.get(f"/api/collection/assignments/{public_assignment_id}", headers=public_headers).json()["assignment"]["tasks"]
        check("bulk rejection comment visible", all(task["status"] == "rejected"
              and task["recording"]["reviewComment"] == "批量返修测试意见" for task in rejected_tasks))
        retry_ids = []
        for index, task in enumerate(public_package_tasks):
            response = upload(client, public_token, task["id"], f"rec_bulk_retry_{index}", wav_bytes(frequency=1900 + index * 50))
            retry_ids.append(response.json()["recording"]["id"])
        bulk_approved = client.post("/api/collection/admin/recordings/bulk-review", headers=admin_headers,
                                    json={"ids": retry_ids, "result": "approved"})
        check("bulk approval succeeds", bulk_approved.status_code == 200 and bulk_approved.json()["count"] == 2)
        approved_batch = client.get(f"/api/collection/admin/batches/{public_batch_id}", headers=admin_headers).json()["batch"]
        check("bulk approval updates batch progress", approved_batch["status"] == "open"
              and approved_batch["approvedRecordings"] == 2)
        repeated_bulk = client.post("/api/collection/admin/recordings/bulk-review", headers=admin_headers,
                                    json={"ids": retry_ids, "result": "approved"})
        check("bulk review rejects stale recordings", repeated_bulk.status_code == 409)
        matched_import = client.post(f"/api/collection/admin/imports/{import_id}/publish", headers=admin_headers, json={
            "assignmentMode": "public", "eligibilityMode": "matched",
            "groups": [{"groupId": group_id, "copiesRequired": 1}],
        })
        matched_batch_id = matched_import.json()["items"][0]["id"]
        matched_hall = client.get("/api/collection/batches", headers=public_headers).json()["items"]
        check("matched package requires regional qualification", all(item["id"] != matched_batch_id for item in matched_hall))
        matched_claim = client.post(f"/api/collection/batches/{matched_batch_id}/claim", headers=public_headers)
        check("matched package rejects unmatched speaker", matched_claim.status_code == 403)

        os.environ.pop("WX_MINIPROGRAM_SECRET", None)
        wechat = client.post("/api/collection/auth/wechat", json={"code": "invalid-test-code"})
        check("wechat login reports missing configuration", wechat.status_code == 503)
        admin_list = client.get("/api/collection/admin/tasks?status=pending&keyword=回归发布语料A", headers=admin_headers)
        check("admin task search", admin_list.status_code == 200 and admin_list.json()["total"] == 1)
        admin_stats = client.get("/api/collection/admin/overview", headers=admin_headers)
        check("admin production stats", admin_stats.status_code == 200 and admin_stats.json()["totalTasks"] >= 10)
        withdrawn = client.delete(f"/api/collection/admin/tasks/{published_ids[1]}", headers=admin_headers)
        check("withdraw pending task", withdrawn.status_code == 200)
        admin_page = client.get("/collection-admin")
        check("collection admin page", admin_page.status_code == 200 and "发布采集任务" in admin_page.text)
        check("collection admin assets", client.get("/static/collection-admin.js").status_code == 200
              and client.get("/static/collection-admin.css").status_code == 200)
        admin_asset = client.get("/static/collection-admin.js")
        check("admin html and assets bypass browser cache", "no-store" in admin_page.headers.get("cache-control", "")
              and "no-store" in admin_asset.headers.get("cache-control", "")
              and "no-store" in admin_stats.headers.get("cache-control", ""))
        forbidden = client.get(f"/api/collection/tasks/{task_ids[0]}", headers=admin_headers)
        check("other user task isolated", forbidden.status_code == 404)

        approved_before = client.get("/api/collection/overview", headers=headers).json()["stats"]["taskCounts"]["approved"]
        first = upload(client, token, task_ids[0], "rec_test_0001", wav_bytes())
        check("valid wav uploaded", first.status_code == 200, first.text[:400])
        check("valid wav enters review", first.json()["task"]["status"] == "submitted", first.text[:400])
        recording_id = first.json()["recording"]["id"]
        check("wav technical metadata", first.json()["recording"]["sampleRate"] == 16000
              and first.json()["recording"]["bitDepth"] == 16 and first.json()["recording"]["channels"] == 1)

        retry = upload(client, token, task_ids[0], "rec_test_0001", wav_bytes())
        check("upload retry idempotent", retry.status_code == 200 and retry.json()["idempotent"]
              and retry.json()["recording"]["id"] == recording_id, retry.text[:400])

        queue = client.get("/api/collection/admin/recordings?status=reviewing", headers=admin_headers)
        check("admin review queue", queue.status_code == 200
              and any(item["id"] == recording_id for item in queue.json()["items"]), queue.text[:300])
        audio = client.get(f"/api/collection/admin/recordings/{recording_id}/audio", headers=admin_headers)
        check("review audio streamed", audio.status_code == 200 and audio.content[:4] == b"RIFF")
        reviewed = client.post(f"/api/collection/admin/recordings/{recording_id}/review",
                               json={"result": "approved"}, headers=admin_headers)
        check("human review approved", reviewed.status_code == 200 and reviewed.json()["task"]["status"] == "approved",
              reviewed.text[:400])
        overview = client.get("/api/collection/overview", headers=headers).json()
        check("approved duration counted", overview["stats"]["approvedSeconds"] > 2
              and overview["stats"]["taskCounts"]["approved"] == approved_before + 1, str(overview["stats"]))

        duplicate = upload(client, token, task_ids[1], "rec_test_0002", wav_bytes())
        duplicate_codes = [issue["code"] for issue in duplicate.json()["recording"]["issues"]]
        check("duplicate audio rejected", duplicate.status_code == 200 and duplicate.json()["task"]["status"] == "rejected"
              and "duplicate_audio" in duplicate_codes, duplicate.text[:400])

        short = upload(client, token, task_ids[2], "rec_test_0003", wav_bytes(duration=1.0, frequency=550))
        short_codes = [issue["code"] for issue in short.json()["recording"]["issues"]]
        check("short audio rejected", short.json()["task"]["status"] == "rejected" and "too_short" in short_codes,
              short.text[:400])

        low_rate = upload(client, token, task_ids[3], "rec_test_0004", wav_bytes(sample_rate=8000, frequency=660))
        low_codes = [issue["code"] for issue in low_rate.json()["recording"]["issues"]]
        check("low sample rate rejected", low_rate.json()["task"]["status"] == "rejected" and "sample_rate" in low_codes,
              low_rate.text[:400])

        reading_batch = client.post("/api/collection/admin/batches", headers=admin_headers, json={
            "assignmentMode": "targeted", "userId": speaker_id, "copiesRequired": 1,
            "recommendedSeconds": 40, "dialect": "吴语", "title": "内容时长机检",
            "tasks": [{"promptText": "长文本" * 30}, {"promptText": "短文本"}],
        })
        reading_assignment_id = reading_batch.json()["assignment"]["assignmentId"]
        reading_tasks = client.get(f"/api/collection/assignments/{reading_assignment_id}", headers=headers).json()["assignment"]["tasks"]
        fast_reading = upload(client, token, reading_tasks[0]["id"], "rec_fast_reading", wav_bytes(frequency=2000))
        fast_codes = [issue["code"] for issue in fast_reading.json()["recording"]["issues"]]
        check("long text with very short audio rejected", fast_reading.json()["task"]["status"] == "rejected"
              and "text_reading_too_fast" in fast_codes and "reference_duration_mismatch" in fast_codes,
              fast_reading.text[:400])
        reference_reading = upload(client, token, reading_tasks[1]["id"], "rec_reference_reading", wav_bytes(frequency=2050))
        reference_codes = [issue["code"] for issue in reference_reading.json()["recording"]["issues"]]
        check("reference duration mismatch detected", reference_reading.json()["task"]["status"] == "rejected"
              and "reference_duration_mismatch" in reference_codes and "text_reading_too_fast" not in reference_codes,
              reference_reading.text[:400])

        rework = upload(client, token, task_ids[4], "rec_test_0005", wav_bytes(frequency=770))
        rework_id = rework.json()["recording"]["id"]
        missing_comment = client.post(f"/api/collection/admin/recordings/{rework_id}/review",
                                      json={"result": "rejected"}, headers=admin_headers)
        check("rejection requires comment", missing_comment.status_code == 400)
        rejected = client.post(f"/api/collection/admin/recordings/{rework_id}/review",
                               json={"result": "rejected", "comment": "请降低环境噪声并重新录制"}, headers=admin_headers)
        check("human rejection returns task", rejected.status_code == 200 and rejected.json()["task"]["status"] == "rejected")
        detail = client.get(f"/api/collection/tasks/{task_ids[4]}", headers=headers).json()
        check("rejection comment visible", detail["task"]["recording"]["reviewComment"] == "请降低环境噪声并重新录制")

        invalid = upload(client, token, task_ids[5], "rec_test_0006", b"not-a-wav")
        check("invalid wav rejected", invalid.status_code == 400, invalid.text[:300])

        profile = client.put("/api/collection/profile", json={"occupation": "回归测试", "consentGiven": False}, headers=headers)
        check("profile and consent saved", profile.status_code == 200 and not profile.json()["profile"]["consentGiven"])
        blocked = upload(client, token, task_ids[5], "rec_test_0007", wav_bytes(frequency=880))
        check("upload blocked without consent", blocked.status_code == 403, blocked.text[:300])
        client.put("/api/collection/profile", json={"consentGiven": True}, headers=headers)
        png = __import__("base64").b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
        avatar = client.post("/api/collection/profile/avatar", headers=headers,
                             files={"file": ("avatar.png", png, "image/png")})
        check("avatar uploaded", avatar.status_code == 200 and avatar.json()["avatarUrl"], avatar.text[:300])
        avatar_file = client.get(f"/api/collection/profile/avatar?token={token}")
        check("avatar readable with session", avatar_file.status_code == 200 and avatar_file.content.startswith(b"\x89PNG"))
        invalid_avatar = client.post("/api/collection/profile/avatar", headers=headers,
                                     files={"file": ("avatar.txt", b"not-image", "text/plain")})
        check("invalid avatar rejected", invalid_avatar.status_code == 400)
        nickname = client.put("/api/collection/profile", json={"nickname": "乡音测试员"}, headers=headers)
        check("nickname saved", nickname.status_code == 200)
        overview_with_avatar = client.get("/api/collection/overview", headers=headers).json()
        check("avatar and nickname in overview", overview_with_avatar["user"]["name"] == "乡音测试员"
              and overview_with_avatar["user"]["avatarUrl"])

        location = client.post("/api/collection/profile/location", headers=headers,
                               json={"latitude": 31.2304, "longitude": 121.4737, "accuracy": 25})
        check("location saved", location.status_code == 200
              and location.json()["profile"]["location"]["latitude"] == 31.2304, location.text[:300])
        check("manual region preserved after location", location.json()["profile"]["province"] == "上海市"
              and location.json()["profile"]["district"] == "青浦区")
        invalid_location = client.post("/api/collection/profile/location", headers=headers,
                                       json={"latitude": 999, "longitude": 121.4737})
        check("invalid coordinates rejected", invalid_location.status_code == 400)

        logout = client.post("/api/collection/auth/logout", headers=headers)
        check("bearer logout", logout.status_code == 200)
        check("revoked token rejected", client.get("/api/collection/overview", headers=headers).status_code == 401)
finally:
    shutil.rmtree(TEMP_DIR, ignore_errors=True)

print("\nFAILED:", fails if fails else "none")
sys.exit(1 if fails else 0)
