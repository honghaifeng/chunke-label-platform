from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import shutil
import tempfile
import uuid
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

from . import collection, db

router = APIRouter(prefix="/api/collection/admin/imports", tags=["方言语料包导入与交付"])
release_router = APIRouter(prefix="/api/collection/admin/releases", tags=["方言发布记录"])
batch_router = APIRouter(prefix="/api/collection/admin/batches", tags=["采集批次标注平台交付"])
MAX_ARCHIVE_BYTES = 100 * 1024 * 1024
MAX_EXTRACTED_BYTES = 500 * 1024 * 1024
MAX_ARCHIVE_FILES = 2000
XML_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
NS = {"m": XML_NS}
ET.register_namespace("", XML_NS)

SCHEMA = """
CREATE TABLE IF NOT EXISTS collection_imports(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_no TEXT UNIQUE NOT NULL,
  original_name TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  tenant_id INTEGER,
  status TEXT NOT NULL DEFAULT 'draft',
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id,file_hash)
);
CREATE TABLE IF NOT EXISTS collection_import_groups(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id INTEGER NOT NULL,
  group_key TEXT NOT NULL,
  dialect TEXT NOT NULL DEFAULT '',
  province TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  district TEXT NOT NULL DEFAULT '',
  relative_dir TEXT NOT NULL,
  xlsx_path TEXT NOT NULL,
  jsonl_path TEXT NOT NULL,
  item_count INTEGER NOT NULL,
  reference_seconds REAL NOT NULL DEFAULT 0,
  batch_id INTEGER,
  UNIQUE(import_id,group_key)
);
CREATE TABLE IF NOT EXISTS collection_import_items(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  position INTEGER NOT NULL,
  source_row INTEGER NOT NULL,
  raw_transcript TEXT NOT NULL,
  transcript TEXT NOT NULL,
  standardized_text TEXT NOT NULL DEFAULT '',
  reference_seconds REAL NOT NULL DEFAULT 15,
  entity TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(group_id,position)
);
CREATE TABLE IF NOT EXISTS collection_releases(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  release_no TEXT UNIQUE NOT NULL,
  import_id INTEGER,
  source_type TEXT NOT NULL DEFAULT 'import',
  title TEXT NOT NULL DEFAULT '',
  tenant_id INTEGER,
  assignment_mode TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_vendor_batches(
  batch_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  delivery_batch_id INTEGER NOT NULL,
  published_by INTEGER NOT NULL,
  published_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_vendor_recordings(
  recording_id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collection_import_groups_import ON collection_import_groups(import_id);
CREATE INDEX IF NOT EXISTS idx_collection_import_items_group ON collection_import_items(group_id,position);
CREATE INDEX IF NOT EXISTS idx_collection_releases_import ON collection_releases(import_id,created_at);
CREATE INDEX IF NOT EXISTS idx_collection_vendor_batches_project ON collection_vendor_batches(project_id);
CREATE INDEX IF NOT EXISTS idx_collection_vendor_recordings_task ON collection_vendor_recordings(task_id);
"""


def init_schema() -> None:
    with db.connect() as conn:
        conn.executescript(SCHEMA)
        batch_columns = {row["name"] for row in conn.execute("PRAGMA table_info(collection_batches)").fetchall()}
        for column in ("import_group_id", "release_id"):
            if column not in batch_columns:
                conn.execute(f"ALTER TABLE collection_batches ADD COLUMN {column} INTEGER")
        if "eligibility_mode" not in batch_columns:
            conn.execute("ALTER TABLE collection_batches ADD COLUMN eligibility_mode TEXT NOT NULL DEFAULT 'open'")
        user_columns = {row["name"] for row in conn.execute("PRAGMA table_info(users)").fetchall()}
        if "user_source" not in user_columns:
            conn.execute("ALTER TABLE users ADD COLUMN user_source TEXT NOT NULL DEFAULT 'internal'")
        conn.execute("UPDATE users SET user_source='external' WHERE username LIKE 'wx_%'")
        conn.execute("UPDATE users SET user_source='internal' WHERE user_source IS NULL OR user_source=''")
        conn.execute(
            "INSERT OR IGNORE INTO orgs(tenant_id,code,name,parent_id,manager_id,status,created_at,org_type)"
            " VALUES(1,'external-speakers','外部发音人',NULL,2,'active',?,'external')",
            (db.now(),),
        )
        external_org = conn.execute("SELECT id FROM orgs WHERE code='external-speakers'").fetchone()
        conn.execute("UPDATE users SET org_id=? WHERE user_source='external'", (external_org["id"],))
        conn.execute(
            "INSERT OR IGNORE INTO tenant_members(tenant_id,user_id,member_role,status,org_id,team_id,created_at)"
            " SELECT 1,id,'external_speaker','active',?,NULL,? FROM users WHERE user_source='external'",
            (external_org["id"], db.now()),
        )
        conn.execute("DELETE FROM project_members WHERE user_id IN (SELECT id FROM users WHERE user_source='external')")
        item_columns = {row["name"] for row in conn.execute("PRAGMA table_info(collection_batch_items)").fetchall()}
        additions = {
            "import_item_id": "INTEGER", "transcript": "TEXT NOT NULL DEFAULT ''",
            "reference_seconds": "REAL", "entity": "TEXT NOT NULL DEFAULT ''",
            "source_row": "INTEGER", "metadata_json": "TEXT NOT NULL DEFAULT '{}'",
        }
        for column, definition in additions.items():
            if column not in item_columns:
                conn.execute(f"ALTER TABLE collection_batch_items ADD COLUMN {column} {definition}")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_collection_batches_import ON collection_batches(import_group_id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_collection_batches_release ON collection_batches(release_id)")
        legacy_imports = conn.execute(
            "SELECT i.* FROM collection_imports i WHERE EXISTS"
            " (SELECT 1 FROM collection_import_groups g JOIN collection_batches b ON b.import_group_id=g.id"
            " WHERE g.import_id=i.id AND b.release_id IS NULL)"
        ).fetchall()
        for imported in legacy_imports:
            first = conn.execute(
                "SELECT b.* FROM collection_batches b JOIN collection_import_groups g ON g.id=b.import_group_id"
                " WHERE g.import_id=? AND b.release_id IS NULL ORDER BY b.id LIMIT 1",
                (imported["id"],),
            ).fetchone()
            cur = conn.execute(
                "INSERT INTO collection_releases(release_no,import_id,source_type,title,tenant_id,assignment_mode,"
                " config_json,created_by,created_at) VALUES(?,?,'import',?,?,?,?,?,?)",
                (f"{imported['import_no']}-R01", imported["id"], imported["original_name"], first["tenant_id"] or imported["tenant_id"],
                 first["assignment_mode"], '{"legacy":true}', first["created_by"], first["created_at"]),
            )
            conn.execute(
                "UPDATE collection_batches SET release_id=? WHERE release_id IS NULL AND import_group_id IN"
                " (SELECT id FROM collection_import_groups WHERE import_id=?)",
                (cur.lastrowid, imported["id"]),
            )
        legacy_batches = conn.execute("SELECT * FROM collection_batches WHERE release_id IS NULL").fetchall()
        for batch in legacy_batches:
            cur = conn.execute(
                "INSERT INTO collection_releases(release_no,import_id,source_type,title,tenant_id,assignment_mode,"
                " config_json,created_by,created_at) VALUES(?,NULL,'manual',?,?,?,'{\"legacy\":true}',?,?)",
                (f"YJSH-LEGACY-B{batch['id']:06d}", batch["title"], batch["tenant_id"], batch["assignment_mode"],
                 batch["created_by"], batch["created_at"]),
            )
            conn.execute("UPDATE collection_batches SET release_id=? WHERE id=?", (cur.lastrowid, batch["id"]))
        conn.execute(
            "UPDATE collection_batches SET tenant_id=COALESCE("
            " (SELECT i.tenant_id FROM collection_import_groups g JOIN collection_imports i ON i.id=g.import_id"
            "  WHERE g.id=collection_batches.import_group_id),"
            " (SELECT r.tenant_id FROM collection_releases r WHERE r.id=collection_batches.release_id),"
            " (SELECT u.tenant_id FROM users u WHERE u.id=collection_batches.created_by))"
            " WHERE tenant_id IS NULL"
        )
        conn.execute(
            "UPDATE collection_tasks SET tenant_id=(SELECT tenant_id FROM collection_batches WHERE id=batch_id)"
            " WHERE batch_id IS NOT NULL AND tenant_id IS NULL"
        )
        conn.commit()


def _imports_root() -> str:
    return os.path.join(collection.COLLECTION_DIR, "imports")


def _managed_import(import_id: int, user: dict) -> dict:
    collection._assert_reviewer(user)
    imported = db.row("SELECT * FROM collection_imports WHERE id=?", (import_id,))
    if not imported:
        raise HTTPException(404, "语料包导入记录不存在")
    if user["platform_role"] != "platform_admin" and imported["tenant_id"] != user.get("tenant_id"):
        raise HTTPException(403, "无权访问该语料包")
    return imported


def _group_out(group: dict) -> dict:
    entity_count = db.row(
        "SELECT COUNT(*) count FROM collection_import_items WHERE group_id=? AND entity<>''",
        (group["id"],),
    )["count"]
    region = " · ".join(x for x in (group["province"], group["city"], group["district"]) if x)
    return {
        "groupId": group["id"], "groupKey": group["group_key"], "dialect": group["dialect"],
        "province": group["province"], "city": group["city"], "district": group["district"], "region": region,
        "itemCount": group["item_count"], "referenceSeconds": round(group["reference_seconds"], 3),
        "entityCount": entity_count, "batchId": group["batch_id"],
        "xlsxName": os.path.basename(group["xlsx_path"]), "jsonlName": os.path.basename(group["jsonl_path"]),
    }


def _import_out(imported: dict, include_items: bool = False) -> dict:
    groups = db.rows("SELECT * FROM collection_import_groups WHERE import_id=? ORDER BY id", (imported["id"],))
    release_count = db.row("SELECT COUNT(*) count FROM collection_releases WHERE import_id=?", (imported["id"],))["count"]
    stats = db.row(
        "SELECT COUNT(*) batch_count,"
        " COALESCE(SUM((SELECT COUNT(*) FROM collection_batch_items bi WHERE bi.batch_id=b.id)*b.copies_required),0) target,"
        " COALESCE(SUM((SELECT COUNT(*) FROM collection_tasks t WHERE t.batch_id=b.id AND t.status='approved')),0) approved"
        " FROM collection_batches b JOIN collection_import_groups g ON g.id=b.import_group_id WHERE g.import_id=?",
        (imported["id"],),
    )
    creator = db.row("SELECT name FROM users WHERE id=?", (imported["created_by"],))
    result = {
        "id": imported["id"], "importNo": imported["import_no"], "originalName": imported["original_name"],
        "status": imported["status"], "createdAt": imported["created_at"],
        "createdByName": creator["name"] if creator else "未知用户",
        "releaseCount": release_count, "batchCount": stats["batch_count"],
        "targetRecordings": stats["target"], "approvedRecordings": stats["approved"],
        "groupCount": len(groups), "itemCount": sum(group["item_count"] for group in groups),
        "referenceSeconds": round(sum(group["reference_seconds"] for group in groups), 3),
        "groups": [_group_out(group) for group in groups],
        "exportUrl": f"/api/collection/admin/imports/{imported['id']}/export",
    }
    if include_items:
        for group_result, group in zip(result["groups"], groups):
            items = db.rows(
                "SELECT * FROM collection_import_items WHERE group_id=? ORDER BY position LIMIT 5",
                (group["id"],),
            )
            group_result["previewItems"] = [{
                "position": item["position"], "promptText": item["raw_transcript"],
                "standardizedText": item["standardized_text"], "referenceSeconds": item["reference_seconds"],
                "entity": item["entity"],
            } for item in items]
    return result


def _safe_member_name(name: str) -> str:
    normalized = name.replace("\\", "/")
    path = PurePosixPath(normalized)
    if path.is_absolute() or ".." in path.parts or (path.parts and ":" in path.parts[0]):
        raise HTTPException(400, f"压缩包包含不安全路径：{name}")
    return str(path)


def _check_archive_limits(members: list[tuple[str, int]]) -> None:
    if len(members) > MAX_ARCHIVE_FILES:
        raise HTTPException(400, "压缩包文件数量过多")
    if sum(size for _, size in members) > MAX_EXTRACTED_BYTES:
        raise HTTPException(413, "压缩包解压后超过 500MB")


def _extract_archive(path: str, suffix: str, target: str) -> None:
    if suffix == ".zip":
        try:
            with zipfile.ZipFile(path) as archive:
                _check_archive_limits([(info.filename, info.file_size) for info in archive.infolist()])
                for info in archive.infolist():
                    name = _safe_member_name(info.filename)
                    if info.is_dir() or Path(name).suffix.lower() not in (".xlsx", ".jsonl"):
                        continue
                    if info.file_size > 20 * 1024 * 1024:
                        raise HTTPException(413, "单个语料模板不能超过 20MB")
                    destination = os.path.join(target, name)
                    os.makedirs(os.path.dirname(destination), exist_ok=True)
                    with archive.open(info) as source, open(destination, "wb") as output:
                        shutil.copyfileobj(source, output)
        except zipfile.BadZipFile as exc:
            raise HTTPException(400, "ZIP 压缩包已损坏或格式不正确") from exc
        return
    try:
        import py7zr
    except ImportError as exc:
        raise HTTPException(503, "服务端未安装 7z 解析依赖，请安装 requirements.txt 中的 py7zr") from exc
    try:
        with py7zr.SevenZipFile(path, "r") as archive:
            members = [(info.filename, info.uncompressed or 0) for info in archive.list()]
            _check_archive_limits(members)
            for name, _ in members:
                _safe_member_name(name)
            archive.extractall(target)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(400, "7z 压缩包无法读取，可能已损坏或使用了不支持的加密方式") from exc


def _cell_text(cell: ET.Element, shared: list[str]) -> str:
    kind = cell.get("t")
    if kind == "inlineStr":
        node = cell.find("m:is", NS)
        return "".join(node.itertext()) if node is not None else ""
    node = cell.find("m:v", NS)
    value = node.text if node is not None and node.text is not None else ""
    if kind == "s" and value:
        return shared[int(value)]
    if kind == "b":
        return "1" if value == "1" else "0"
    return value


def _xlsx_table(path: str) -> tuple[list[str], list[dict]]:
    try:
        with zipfile.ZipFile(path) as archive:
            shared = []
            if "xl/sharedStrings.xml" in archive.namelist():
                xml = ET.fromstring(archive.read("xl/sharedStrings.xml"))
                shared = ["".join(node.itertext()) for node in xml.findall("m:si", NS)]
            sheets = sorted(name for name in archive.namelist()
                            if name.startswith("xl/worksheets/sheet") and name.endswith(".xml"))
            if not sheets:
                raise ValueError("missing worksheet")
            xml = ET.fromstring(archive.read(sheets[0]))
            raw_rows = xml.findall(".//m:sheetData/m:row", NS)
            if not raw_rows:
                raise ValueError("empty worksheet")
            parsed = []
            for row in raw_rows:
                values = {}
                for cell in row.findall("m:c", NS):
                    column = re.match(r"[A-Z]+", cell.get("r", ""))
                    if column:
                        values[column.group()] = _cell_text(cell, shared)
                parsed.append((int(row.get("r", len(parsed) + 1)), values))
            headers = list(parsed[0][1].values())
            rows = []
            for row_number, values in parsed[1:]:
                row = {header: values.get(column, "") for column, header in zip(parsed[0][1], headers)}
                row["_rowNumber"] = row_number
                rows.append(row)
            return headers, rows
    except (zipfile.BadZipFile, ET.ParseError, ValueError, IndexError) as exc:
        raise HTTPException(400, f"XLSX 文件无法解析：{os.path.basename(path)}") from exc


def _parse_group(xlsx_path: str, jsonl_path: str, relative_dir: str) -> dict:
    headers, rows = _xlsx_table(xlsx_path)
    required = {"audio_id", "audio_path", "duration", "raw_transcript", "transcript", "standardized_text",
                "speaker_id", "language", "gender", "age", "省级", "噪音场景", "entity"}
    missing = sorted(required - set(headers))
    if missing:
        raise HTTPException(400, f"{relative_dir} 的 XLSX 缺少字段：{', '.join(missing)}")
    try:
        records = [json.loads(line) for line in Path(jsonl_path).read_text(encoding="utf-8").splitlines() if line.strip()]
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise HTTPException(400, f"{relative_dir} 的 JSONL 无法解析") from exc
    if not rows or len(rows) != len(records):
        raise HTTPException(400, f"{relative_dir} 的 XLSX 与 JSONL 条数不一致")
    items = []
    region = None
    prompts = set()
    for position, (row, record) in enumerate(zip(rows, records), 1):
        segments = record.get("segments")
        if not isinstance(segments, list) or len(segments) != 1 or not isinstance(segments[0], dict):
            raise HTTPException(400, f"{relative_dir} 第 {position} 条必须且只能包含一个语音片段")
        segment = segments[0]
        info = segment.get("extra_info") or {}
        current_region = tuple(str(info.get(key) or "").strip() for key in ("language", "省级", "地级", "区/县级"))
        if not all(current_region):
            raise HTTPException(400, f"{relative_dir} 第 {position} 条缺少方言或省市区信息")
        if region is None:
            region = current_region
        elif region != current_region:
            raise HTTPException(400, f"{relative_dir} 混入了不同方言或地区的语料")
        raw = str(segment.get("raw_transcript") or "").strip()
        transcript = str(segment.get("transcript") or "").strip()
        standard = str(segment.get("standardized_text") or "").strip()
        if not raw or raw != str(row.get("raw_transcript") or "").strip():
            raise HTTPException(400, f"{relative_dir} 第 {position} 条 XLSX 与 JSONL 原文不一致")
        if transcript != str(row.get("transcript") or "").strip() or standard != str(row.get("standardized_text") or "").strip():
            raise HTTPException(400, f"{relative_dir} 第 {position} 条转写或标准义不一致")
        if raw in prompts:
            raise HTTPException(400, f"{relative_dir} 存在重复语料：{raw[:40]}")
        prompts.add(raw)
        try:
            reference = float(row.get("duration") or 15)
        except (TypeError, ValueError) as exc:
            raise HTTPException(400, f"{relative_dir} 第 {position} 条参考时长不是数字") from exc
        if not collection.MIN_DURATION <= reference <= collection.MAX_DURATION:
            raise HTTPException(400, f"{relative_dir} 第 {position} 条参考时长需在 2～60 秒之间")
        items.append({
            "position": position, "source_row": row["_rowNumber"], "raw_transcript": raw,
            "transcript": transcript, "standardized_text": standard, "reference_seconds": reference,
            "entity": str(row.get("entity") or "").strip(),
            "metadata_json": json.dumps({"xlsx": row, "jsonl": record}, ensure_ascii=False),
        })
    return {
        "group_key": relative_dir, "dialect": region[0], "province": region[1], "city": region[2],
        "district": region[3], "relative_dir": relative_dir, "items": items,
        "reference_seconds": sum(item["reference_seconds"] for item in items),
    }


def _parse_package(extracted: str) -> list[dict]:
    files = [path for path in Path(extracted).rglob("*") if path.is_file()]
    xlsx_files = [path for path in files if path.suffix.lower() == ".xlsx" and not path.name.startswith("~$")]
    jsonl_files = [path for path in files if path.suffix.lower() == ".jsonl"]
    if not xlsx_files or not jsonl_files:
        raise HTTPException(400, "未识别到配对的 XLSX 语料表和 JSONL 元数据")
    groups = []
    directories = sorted({path.parent for path in xlsx_files + jsonl_files})
    for directory in directories:
        xlsx_siblings = [path for path in xlsx_files if path.parent == directory]
        jsonl_siblings = [path for path in jsonl_files if path.parent == directory]
        if len(xlsx_siblings) != 1 or len(jsonl_siblings) != 1:
            raise HTTPException(400, f"{directory.name} 需要且只能包含一份 XLSX 和一份 JSONL")
        relative_dir = directory.relative_to(extracted).as_posix()
        groups.append(_parse_group(str(xlsx_siblings[0]), str(jsonl_siblings[0]), relative_dir))
    if sum(len(group["items"]) for group in groups) > 5000:
        raise HTTPException(413, "单个语料包最多支持 5000 条文本")
    return groups


@router.get("")
def import_records(keyword: str = "", status: str = "all", user: dict = Depends(collection.current_collector)):
    collection._assert_reviewer(user)
    if status not in ("all", "draft", "published"):
        raise HTTPException(400, "不支持的语料包状态")
    clauses = ["1=1"]
    args: list[Any] = []
    if user["platform_role"] != "platform_admin":
        clauses.append("tenant_id=?")
        args.append(user.get("tenant_id"))
    if status != "all":
        clauses.append("status=?")
        args.append(status)
    if keyword.strip():
        clauses.append("(import_no LIKE ? OR original_name LIKE ?)")
        value = f"%{keyword.strip()[:80]}%"
        args.extend([value, value])
    rows = db.rows(
        "SELECT * FROM collection_imports WHERE " + " AND ".join(clauses) + " ORDER BY id DESC LIMIT 200",
        tuple(args),
    )
    return {"items": [_import_out(row) for row in rows], "total": len(rows)}


def _release_out(release: dict, include_batches: bool = False) -> dict:
    imported = db.row("SELECT * FROM collection_imports WHERE id=?", (release["import_id"],)) if release["import_id"] else None
    creator = db.row("SELECT name FROM users WHERE id=?", (release["created_by"],))
    batches = db.rows("SELECT * FROM collection_batches WHERE release_id=? ORDER BY id", (release["id"],))
    batch_items = [collection._batch_out(batch) for batch in batches]
    counts = {status: sum(item["taskCounts"][status] for item in batch_items) for status in collection.TASK_STATUSES}
    target = sum(item["targetRecordings"] for item in batch_items)
    approved = sum(item["approvedRecordings"] for item in batch_items)
    completed = bool(batch_items) and all(item["status"] == "completed" for item in batch_items)
    result = {
        "id": release["id"], "releaseNo": release["release_no"], "sourceType": release["source_type"],
        "sourceImportId": release["import_id"], "title": release["title"],
        "originalName": imported["original_name"] if imported else release["title"],
        "assignmentMode": release["assignment_mode"], "tenantId": release["tenant_id"],
        "createdBy": release["created_by"], "createdByName": creator["name"] if creator else "未知用户",
        "createdAt": release["created_at"], "batchCount": len(batch_items), "targetRecordings": target,
        "approvedRecordings": approved, "taskCounts": counts,
        "completionPercent": min(100, round(approved * 100 / target, 1)) if target else 0,
        "status": "completed" if completed else "open", "statusLabel": "已完成" if completed else "采集中",
        "exportUrl": f"/api/collection/admin/imports/{release['import_id']}/export" if imported and approved else "",
    }
    if include_batches:
        result["batches"] = batch_items
        try:
            result["config"] = json.loads(release["config_json"] or "{}")
        except ValueError:
            result["config"] = {}
    return result


def _managed_release(release_id: int, user: dict) -> dict:
    collection._assert_reviewer(user)
    release = db.row("SELECT * FROM collection_releases WHERE id=?", (release_id,))
    if not release:
        raise HTTPException(404, "发布记录不存在")
    if user["platform_role"] != "platform_admin" and release["tenant_id"] != user.get("tenant_id"):
        raise HTTPException(403, "无权查看该发布记录")
    return release


@release_router.get("")
def release_records(status: str = "all", keyword: str = "", user: dict = Depends(collection.current_collector)):
    collection._assert_reviewer(user)
    if status not in ("all", "open", "completed"):
        raise HTTPException(400, "不支持的发布状态")
    clauses = ["1=1"]
    args: list[Any] = []
    if user["platform_role"] != "platform_admin":
        clauses.append("r.tenant_id=?")
        args.append(user.get("tenant_id"))
    if keyword.strip():
        clauses.append("(r.release_no LIKE ? OR r.title LIKE ? OR i.original_name LIKE ?)")
        value = f"%{keyword.strip()[:80]}%"
        args.extend([value, value, value])
    rows = db.rows(
        "SELECT r.* FROM collection_releases r LEFT JOIN collection_imports i ON i.id=r.import_id WHERE " +
        " AND ".join(clauses) + " ORDER BY r.id DESC LIMIT 500",
        tuple(args),
    )
    items = [_release_out(release) for release in rows]
    if status != "all":
        items = [item for item in items if item["status"] == status]
    return {"items": items[:200], "total": len(items)}


@release_router.get("/{release_id}")
def release_detail(release_id: int, user: dict = Depends(collection.current_collector)):
    release = _managed_release(release_id, user)
    return {"release": _release_out(release, include_batches=True)}


@router.post("")
async def upload_import(file: UploadFile = File(...), user: dict = Depends(collection.current_collector)):
    collection._assert_manager(user)
    original_name = os.path.basename(file.filename or "语料包")
    suffix = Path(original_name).suffix.lower()
    if suffix not in (".7z", ".zip"):
        raise HTTPException(400, "请上传 .7z 或 .zip 语料包")
    os.makedirs(db.TMP_DIR, exist_ok=True)
    workdir = tempfile.mkdtemp(prefix="collection-import-", dir=db.TMP_DIR)
    archive_path = os.path.join(workdir, "package" + suffix)
    digest = hashlib.sha256()
    size = 0
    try:
        with open(archive_path, "wb") as output:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_ARCHIVE_BYTES:
                    raise HTTPException(413, "语料包不能超过 100MB")
                digest.update(chunk)
                output.write(chunk)
        if not size:
            raise HTTPException(400, "语料包不能为空")
        file_hash = digest.hexdigest()
        existing = db.row("SELECT * FROM collection_imports WHERE tenant_id IS ? AND file_hash=?",
                          (user.get("tenant_id"), file_hash))
        if existing:
            return {"import": _import_out(existing, include_items=True), "idempotent": True}
        extracted = os.path.join(workdir, "extracted")
        os.makedirs(extracted)
        _extract_archive(archive_path, suffix, extracted)
        groups = _parse_package(extracted)
        import_no = f"YJSH-IMPORT-{uuid.uuid4().hex[:10].upper()}"
        root = os.path.join(_imports_root(), import_no)
        os.makedirs(root, exist_ok=False)
        shutil.copyfile(archive_path, os.path.join(root, "original" + suffix))
        now = db.now()
        with db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            cur = conn.execute(
                "INSERT INTO collection_imports(import_no,original_name,file_hash,tenant_id,status,created_by,created_at,updated_at)"
                " VALUES(?,?,?,?,'draft',?,?,?)",
                (import_no, original_name, file_hash, user.get("tenant_id"), user["id"], now, now),
            )
            import_id = cur.lastrowid
            for group in groups:
                source_dir = os.path.join(root, "source", group["relative_dir"])
                os.makedirs(source_dir, exist_ok=True)
                xlsx_source = os.path.join(extracted, group["relative_dir"],
                                           os.path.basename(next(path for path in Path(extracted, group["relative_dir"]).glob("*.xlsx"))))
                jsonl_source = os.path.join(extracted, group["relative_dir"],
                                            os.path.basename(next(path for path in Path(extracted, group["relative_dir"]).glob("*.jsonl"))))
                xlsx_path = os.path.join(source_dir, os.path.basename(xlsx_source))
                jsonl_path = os.path.join(source_dir, os.path.basename(jsonl_source))
                shutil.copyfile(xlsx_source, xlsx_path)
                shutil.copyfile(jsonl_source, jsonl_path)
                cur = conn.execute(
                    "INSERT INTO collection_import_groups(import_id,group_key,dialect,province,city,district,relative_dir,"
                    " xlsx_path,jsonl_path,item_count,reference_seconds) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                    (import_id, group["group_key"], group["dialect"], group["province"], group["city"],
                     group["district"], group["relative_dir"], xlsx_path, jsonl_path,
                     len(group["items"]), group["reference_seconds"]),
                )
                group_id = cur.lastrowid
                for item in group["items"]:
                    conn.execute(
                        "INSERT INTO collection_import_items(group_id,position,source_row,raw_transcript,transcript,"
                        " standardized_text,reference_seconds,entity,metadata_json) VALUES(?,?,?,?,?,?,?,?,?)",
                        (group_id, item["position"], item["source_row"], item["raw_transcript"], item["transcript"],
                         item["standardized_text"], item["reference_seconds"], item["entity"], item["metadata_json"]),
                    )
            conn.commit()
        db.log(user["id"], "collection_import_upload", str(import_id),
               f"{original_name}: {len(groups)} 个地区批次")
        imported = db.row("SELECT * FROM collection_imports WHERE id=?", (import_id,))
        return {"import": _import_out(imported, include_items=True), "idempotent": False}
    except Exception:
        if 'root' in locals() and os.path.isdir(root):
            shutil.rmtree(root, ignore_errors=True)
        raise
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


@router.get("/{import_id}")
def import_detail(import_id: int, user: dict = Depends(collection.current_collector)):
    imported = _managed_import(import_id, user)
    return {"import": _import_out(imported, include_items=True)}


@router.post("/{import_id}/publish")
def publish_import(import_id: int, body: dict, user: dict = Depends(collection.current_collector)):
    collection._assert_manager(user)
    imported = _managed_import(import_id, user)
    groups = db.rows("SELECT * FROM collection_import_groups WHERE import_id=? ORDER BY id", (import_id,))
    assignment_mode = str(body.get("assignmentMode") or "targeted")
    if assignment_mode not in ("targeted", "public"):
        raise HTTPException(400, "采集方式不正确")
    eligibility_mode = str(body.get("eligibilityMode") or "open")
    if eligibility_mode not in ("open", "matched"):
        raise HTTPException(400, "公开范围必须为全民开放或方言地区匹配")
    configs = body.get("groups") if isinstance(body.get("groups"), list) else []
    config_map = {}
    for config in configs:
        try:
            config_map[int(config.get("groupId"))] = config
        except (TypeError, ValueError) as exc:
            raise HTTPException(400, "地区批次配置不正确") from exc
    prepared = []
    for group in groups:
        config = config_map.get(group["id"], {})
        try:
            copies = int(config.get("copiesRequired") or body.get("copiesRequired") or 1)
        except (TypeError, ValueError) as exc:
            raise HTTPException(400, "每条采集份数必须为整数") from exc
        if not 1 <= copies <= 100:
            raise HTTPException(400, "每条采集份数应为 1～100")
        speaker = None
        if assignment_mode == "targeted":
            if copies != 1:
                raise HTTPException(400, "定向采集每条只能为 1 份")
            try:
                speaker_id = int(config.get("userId") or body.get("userId") or 0)
            except (TypeError, ValueError) as exc:
                raise HTTPException(400, "定向采集请选择发音人") from exc
            speaker = db.row("SELECT * FROM users WHERE id=? AND platform_role='annotator' AND status='active'", (speaker_id,))
            if not speaker:
                raise HTTPException(404, f"{group['district']} 尚未选择有效发音人")
            if user["platform_role"] != "platform_admin" and speaker["tenant_id"] != user.get("tenant_id"):
                raise HTTPException(403, "不能向其他租户的发音人发布任务")
        prepared.append((group, copies, speaker))
    now = db.now()
    batch_ids = []
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        release_round = conn.execute(
            "SELECT COUNT(*) count FROM collection_releases WHERE import_id=?",
            (import_id,),
        ).fetchone()["count"] + 1
        release_no = f"{imported['import_no']}-R{release_round:02d}"
        release_tenant = next((speaker["tenant_id"] or imported["tenant_id"] for _, _, speaker in prepared if speaker), imported["tenant_id"])
        release = conn.execute(
            "INSERT INTO collection_releases(release_no,import_id,source_type,title,tenant_id,assignment_mode,"
            " config_json,created_by,created_at) VALUES(?,?,'import',?,?,?,?,?,?)",
            (release_no, import_id, imported["original_name"], release_tenant, assignment_mode,
             json.dumps(body, ensure_ascii=False), user["id"], now),
        )
        release_id = release.lastrowid
        for group, copies, speaker in prepared:
            batch_no = f"{imported['import_no']}-G{group['id']:04d}"
            title = f"{Path(imported['original_name']).stem}｜{group['district']}"
            if release_round > 1:
                batch_no += f"-R{release_round:02d}"
                title += f"（第{release_round}轮）"
            tenant_id = (speaker["tenant_id"] or imported["tenant_id"]) if speaker else imported["tenant_id"]
            recommended = round(group["reference_seconds"] / group["item_count"], 3)
            cur = conn.execute(
                "INSERT INTO collection_batches(batch_no,title,tenant_id,assignment_mode,dialect,province,city,district,"
                " scenario,recommended_seconds,copies_required,status,created_by,created_at,updated_at,import_group_id,release_id,eligibility_mode)"
                " VALUES(?,?,?,?,?,?,?,?, '语料包采集',?,?,'open',?,?,?,?,?,?)",
                (batch_no, title, tenant_id, assignment_mode, group["dialect"], group["province"], group["city"],
                 group["district"], recommended, copies, user["id"], now, now, group["id"], release_id, eligibility_mode),
            )
            batch_id = cur.lastrowid
            batch_ids.append(batch_id)
            items = conn.execute(
                "SELECT * FROM collection_import_items WHERE group_id=? ORDER BY position", (group["id"],)
            ).fetchall()
            for item in items:
                conn.execute(
                    "INSERT INTO collection_batch_items(batch_id,position,prompt_text,standardized_text,import_item_id,"
                    " transcript,reference_seconds,entity,source_row,metadata_json) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (batch_id, item["position"], item["raw_transcript"], item["standardized_text"], item["id"],
                     item["transcript"], item["reference_seconds"], item["entity"], item["source_row"], item["metadata_json"]),
                )
            batch = conn.execute("SELECT * FROM collection_batches WHERE id=?", (batch_id,)).fetchone()
            if speaker:
                collection._create_assignment(conn, batch, speaker["id"])
            conn.execute("UPDATE collection_import_groups SET batch_id=? WHERE id=?", (batch_id, group["id"]))
        conn.execute("UPDATE collection_imports SET status='published',updated_at=? WHERE id=?", (now, import_id))
        conn.commit()
    db.log(user["id"], "collection_import_publish", str(import_id), f"发布 {len(batch_ids)} 个地区批次")
    return {"items": [collection._batch_out(db.row("SELECT * FROM collection_batches WHERE id=?", (batch_id,)))
                      for batch_id in batch_ids], "count": len(batch_ids),
            "releaseId": release_id, "releaseNo": release_no, "round": release_round}


@batch_router.post("/{batch_id}/publish-vendor")
def publish_batch_to_vendor(batch_id: int, user: dict = Depends(collection.current_collector)):
    collection._assert_manager(user)
    batch = collection._managed_batch(batch_id, user)
    if batch["status"] != "completed":
        raise HTTPException(409, "仅已完成的采集批次可以发布到标注平台")
    existing = db.row("SELECT * FROM collection_vendor_batches WHERE batch_id=?", (batch_id,))
    if existing:
        return {"projectId": existing["project_id"], "deliveryBatchId": existing["delivery_batch_id"],
                "taskCount": db.row("SELECT COUNT(*) count FROM tasks WHERE project_id=? AND deleted=0",
                                    (existing["project_id"],))["count"], "idempotent": True}
    recordings = db.rows(
        "SELECT r.id recording_id,r.user_id,r.file_path,r.duration,t.task_no,bi.position,bi.prompt_text,bi.transcript,"
        " bi.standardized_text,bi.entity,bi.reference_seconds,p.speaker_code,p.gender"
        " FROM collection_recordings r JOIN collection_tasks t ON t.id=r.task_id"
        " JOIN collection_batch_items bi ON bi.id=t.batch_item_id"
        " LEFT JOIN collection_profiles p ON p.user_id=r.user_id"
        " WHERE t.batch_id=? AND r.status='approved' AND t.status='approved' ORDER BY bi.position,r.id",
        (batch_id,),
    )
    if not recordings:
        raise HTTPException(409, "该批次没有可交付的合格录音")
    now = db.now()
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("SELECT batch_id FROM collection_vendor_batches WHERE batch_id=?", (batch_id,)).fetchone():
            raise HTTPException(409, "该批次已发布，请刷新后重试")
        project = conn.execute("SELECT * FROM projects WHERE code=?", (f"COLLECTION-BATCH-{batch_id}",)).fetchone()
        if project:
            project_id = project["id"]
        else:
            cur = conn.execute(
                "INSERT INTO projects(code,name,modality,description,owner_id,status,label_config,tenant_id,lang,created_at)"
                " VALUES(?,?,?,?,?,'active',?,?,?,?)",
                (f"COLLECTION-BATCH-{batch_id}", batch["title"], "audio",
                 f"小程序方言采集交付 · {batch['batch_no']}", user["id"],
                 json.dumps({"source": "collection", "batchNo": batch["batch_no"]}, ensure_ascii=False),
                 batch["tenant_id"], batch["dialect"], now),
            )
            project_id = cur.lastrowid
        conn.execute("INSERT OR IGNORE INTO project_members(project_id,user_id,project_role) VALUES(?,?,'manager')",
                     (project_id, user["id"]))
        cur = conn.execute(
            "INSERT INTO delivery_batches(project_id,code,name,task_count,hours,status,created_by,created_at,updated_at)"
            " VALUES(?,?,?,?,?,'pending',?,?,?)",
            (project_id, batch["batch_no"], batch["title"], len(recordings),
             round(sum(row["duration"] for row in recordings) / 3600, 4), user["id"], now, now),
        )
        delivery_batch_id = cur.lastrowid
        conn.execute(
            "INSERT INTO delivery_nodes(batch_id,project_id,name,task_count,hours,status,acceptor,created_at)"
            " VALUES(?,?,?,?,?,'pending','',?)",
            (delivery_batch_id, project_id, batch["title"], len(recordings),
             round(sum(row["duration"] for row in recordings) / 3600, 4), now),
        )
        for recording in recordings:
            speaker = recording["speaker_code"] or f"SPK{recording['user_id']:06d}"
            text = recording["transcript"] or recording["prompt_text"]
            cur = conn.execute(
                "INSERT INTO tasks(project_id,name,media_path,media_type,duration,status,assignee_id,reviewer_id,"
                " priority,batch,created_at,updated_at,external_id,qc_node)"
                " VALUES(?,?,?,?,?,'pending',NULL,NULL,'normal',?,?,?,?,'')",
                (project_id, f"{batch['title']} · 第{recording['position']}条 · {speaker}", recording["file_path"],
                 "audio", recording["duration"], batch["batch_no"], now, now, recording["task_no"]),
            )
            task_id = cur.lastrowid
            segment = {"start": 0, "end": recording["duration"], "text": text, "spk": speaker, "speaker": speaker}
            payload = {"segments": [segment], "standardizedText": recording["standardized_text"],
                       "promptText": recording["prompt_text"],
                       "entity": recording["entity"], "referenceSeconds": recording["reference_seconds"],
                       "source": "miniapp_collection", "sourceRecordingId": recording["recording_id"]}
            cur = conn.execute(
                "INSERT INTO annotations(task_id,user_id,payload,prelabel,status,version,created_at,updated_at)"
                " VALUES(?,?,?,?, 'draft',1,?,?)",
                (task_id, user["id"], json.dumps(payload, ensure_ascii=False), "{}", now, now),
            )
            annotation_id = cur.lastrowid
            conn.execute(
                "INSERT INTO annotation_segments(task_id,annotation_id,idx,\"start\",\"end\",speaker,text,status,qc_note,easy,created_at,updated_at)"
                " VALUES(?,?,1,0,?,?,?,'pending','',0,?,?)",
                (task_id, annotation_id, recording["duration"], speaker, text, now, now),
            )
            conn.execute("INSERT INTO collection_vendor_recordings(recording_id,task_id) VALUES(?,?)",
                         (recording["recording_id"], task_id))
        conn.execute("INSERT INTO collection_vendor_batches(batch_id,project_id,delivery_batch_id,published_by,published_at)"
                     " VALUES(?,?,?,?,?)", (batch_id, project_id, delivery_batch_id, user["id"], now))
        conn.commit()
    db.log(user["id"], "collection_publish_vendor", str(batch_id), f"项目 {project_id} · {len(recordings)} 条")
    return {"projectId": project_id, "deliveryBatchId": delivery_batch_id,
            "taskCount": len(recordings), "idempotent": False}


def _set_cell(row: ET.Element, column: str, value: Any, numeric: bool = False) -> None:
    row_number = row.get("r")
    cell = next((node for node in row.findall("m:c", NS) if node.get("r", "").startswith(column)), None)
    if cell is None:
        cell = ET.SubElement(row, f"{{{XML_NS}}}c", {"r": f"{column}{row_number}"})
    cell.set("r", f"{column}{row_number}")
    for child in list(cell):
        cell.remove(child)
    if numeric:
        cell.set("t", "n")
        node = ET.SubElement(cell, f"{{{XML_NS}}}v")
        node.text = str(value)
    else:
        cell.set("t", "inlineStr")
        inline = ET.SubElement(cell, f"{{{XML_NS}}}is")
        text = ET.SubElement(inline, f"{{{XML_NS}}}t")
        text.text = "" if value is None else str(value)


def _delivery_xlsx(template: str, records: list[dict]) -> bytes:
    with zipfile.ZipFile(template) as source:
        sheet_name = sorted(name for name in source.namelist()
                            if name.startswith("xl/worksheets/sheet") and name.endswith(".xml"))[0]
        xml = ET.fromstring(source.read(sheet_name))
        sheet_data = xml.find(".//m:sheetData", NS)
        original_rows = sheet_data.findall("m:row", NS)
        header = original_rows[0]
        templates = original_rows[1:]
        for row in list(sheet_data):
            sheet_data.remove(row)
        sheet_data.append(header)
        for output_index, record in enumerate(records, 2):
            row = copy.deepcopy(templates[record["position"] - 1])
            row.set("r", str(output_index))
            values = {
                "A": record["audio_id"], "B": record["audio_path"], "C": record["duration"], "D": 0,
                "E": record["duration"], "F": record["raw_transcript"], "G": record["transcript"],
                "H": record["standardized_text"], "I": record["speaker_code"], "J": "",
                "K": record["dialect"], "L": record["gender"] or "", "M": "",
                "N": record["province"] + record["city"] + record["district"], "O": record["noise"], "P": record["entity"],
            }
            for column, value in values.items():
                _set_cell(row, column, value, numeric=column in ("C", "D", "E"))
            sheet_data.append(row)
        output = __import__("io").BytesIO()
        with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as target:
            for info in source.infolist():
                target.writestr(info, ET.tostring(xml, encoding="utf-8", xml_declaration=True)
                                if info.filename == sheet_name else source.read(info.filename))
        return output.getvalue()


def _delivery_jsonl(record: dict) -> str:
    metadata = json.loads(record["metadata_json"] or "{}")
    original = copy.deepcopy(metadata.get("jsonl") or {})
    original.update({"audio_id": record["audio_id"], "audio_path": record["audio_path"], "duration": record["duration"]})
    segment = (original.get("segments") or [{}])[0]
    segment.update({
        "segment_id": record["audio_id"] + "-S001", "start_time": 0, "end_time": record["duration"],
        "raw_transcript": record["raw_transcript"], "transcript": record["transcript"],
        "standardized_text": record["standardized_text"],
    })
    info = segment.setdefault("extra_info", {})
    info.update({"language": record["dialect"], "gender": record["gender"] or "", "age": None,
                 "省级": record["province"], "地级": record["city"], "区/县级": record["district"],
                 "噪音场景": record["noise"]})
    original["segments"] = [segment]
    return json.dumps(original, ensure_ascii=False)


@router.get("/{import_id}/export")
def export_import(import_id: int, user: dict = Depends(collection.current_collector)):
    imported = _managed_import(import_id, user)
    rows = db.rows(
        "SELECT r.id recording_id,r.file_path,r.duration,bi.position,bi.prompt_text raw_transcript,bi.transcript,"
        " bi.standardized_text,bi.entity,bi.metadata_json,g.id group_id,g.relative_dir,g.xlsx_path,g.jsonl_path,"
        " g.dialect,g.province,g.city,g.district,p.speaker_code,p.gender"
        " FROM collection_recordings r JOIN collection_tasks t ON t.id=r.task_id"
        " JOIN collection_batch_items bi ON bi.id=t.batch_item_id"
        " JOIN collection_import_items ii ON ii.id=bi.import_item_id"
        " JOIN collection_import_groups g ON g.id=ii.group_id"
        " JOIN users u ON u.id=r.user_id LEFT JOIN collection_profiles p ON p.user_id=u.id"
        " WHERE g.import_id=? AND r.status='approved' AND t.status='approved'"
        " ORDER BY g.id,bi.position,r.id",
        (import_id,),
    )
    records = []
    for row in rows:
        if not os.path.isfile(row["file_path"]):
            raise HTTPException(409, f"合格录音文件缺失：{row['recording_id']}")
        metadata = json.loads(row["metadata_json"] or "{}")
        info = (metadata.get("jsonl", {}).get("segments") or [{}])[0].get("extra_info", {})
        audio_id = Path(row["file_path"]).stem
        row.update({
            "audio_id": audio_id, "audio_path": f"audio/{os.path.basename(row['file_path'])}",
            "speaker_code": row["speaker_code"] or f"SPK{row['recording_id']:06d}",
            "noise": info.get("噪音场景") or "",
        })
        records.append(row)
    if not records:
        raise HTTPException(409, "尚没有质检通过的录音，暂不能导出交付包")
    os.makedirs(db.TMP_DIR, exist_ok=True)
    descriptor, output_path = tempfile.mkstemp(prefix=f"delivery-{imported['import_no']}-", suffix=".zip", dir=db.TMP_DIR)
    os.close(descriptor)
    try:
        with zipfile.ZipFile(output_path, "w", zipfile.ZIP_DEFLATED) as archive:
            for group in db.rows("SELECT * FROM collection_import_groups WHERE import_id=? ORDER BY id", (import_id,)):
                group_records = [record for record in records if record["group_id"] == group["id"]]
                if not group_records:
                    continue
                for record in group_records:
                    archive.write(record["file_path"], str(PurePosixPath(group["relative_dir"], record["audio_path"])))
                archive.writestr(str(PurePosixPath(group["relative_dir"], os.path.basename(group["xlsx_path"]))),
                                 _delivery_xlsx(group["xlsx_path"], group_records))
                jsonl = "".join(_delivery_jsonl(record) + "\n" for record in group_records)
                archive.writestr(str(PurePosixPath(group["relative_dir"], os.path.basename(group["jsonl_path"]))), jsonl)
    except Exception:
        if os.path.exists(output_path):
            os.remove(output_path)
        raise
    cleanup = BackgroundTask(lambda: os.path.exists(output_path) and os.remove(output_path))
    return FileResponse(output_path, media_type="application/zip",
                        filename=f"{Path(imported['original_name']).stem}-合格交付.zip", background=cleanup)
