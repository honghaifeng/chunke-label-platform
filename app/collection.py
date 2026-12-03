"""XR方言留声机小程序：方言采集、音频机检与质检返修接口。"""
from __future__ import annotations

import audioop
import hashlib
import json
import os
import re
import uuid
import wave
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse

from . import auth, db

router = APIRouter(prefix="/api/collection", tags=["XR方言留声机采集"])

COLLECTION_DIR = os.path.join(db.MEDIA_DIR, "collection")
VENDOR_PUBLIC_URL = os.getenv("VENDOR_PUBLIC_URL", "https://mark.tmpchunke.com")
MAX_AUDIO_BYTES = 25 * 1024 * 1024
MIN_DURATION = 2.0
MAX_DURATION = 60.0
TASK_STATUSES = ("pending", "submitted", "rejected", "approved")
STATUS_LABELS = {
    "pending": "待录制",
    "submitted": "质检中",
    "rejected": "待返修",
    "approved": "已通过",
}
QUALIFICATION_LABELS = {"pending": "待审核", "approved": "已认证", "rejected": "未通过"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS collection_profiles(
  user_id INTEGER PRIMARY KEY,
  speaker_code TEXT UNIQUE NOT NULL,
  gender TEXT NOT NULL DEFAULT '',
  age_group TEXT NOT NULL DEFAULT '',
  occupation TEXT NOT NULL DEFAULT '',
  province TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  district TEXT NOT NULL DEFAULT '',
  dialect TEXT NOT NULL DEFAULT '',
  qualification_status TEXT NOT NULL DEFAULT 'pending',
  consent_given INTEGER NOT NULL DEFAULT 0,
  target_seconds REAL NOT NULL DEFAULT 7200,
  avatar_path TEXT NOT NULL DEFAULT '',
  latitude REAL,
  longitude REAL,
  location_accuracy REAL,
  location_address TEXT NOT NULL DEFAULT '',
  location_source TEXT NOT NULL DEFAULT '',
  location_updated_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_tasks(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_no TEXT UNIQUE NOT NULL,
  user_id INTEGER NOT NULL,
  tenant_id INTEGER,
  dialect TEXT NOT NULL DEFAULT '',
  province TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  district TEXT NOT NULL DEFAULT '',
  scenario TEXT NOT NULL DEFAULT '',
  prompt_text TEXT NOT NULL,
  standardized_text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  recommended_seconds REAL NOT NULL DEFAULT 15,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  assignment_mode TEXT NOT NULL DEFAULT 'targeted'
);
CREATE TABLE IF NOT EXISTS collection_recordings(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  local_id TEXT NOT NULL,
  original_name TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  duration REAL NOT NULL,
  sample_rate INTEGER NOT NULL,
  bit_depth INTEGER NOT NULL,
  channels INTEGER NOT NULL,
  status TEXT NOT NULL,
  qc_issues TEXT NOT NULL DEFAULT '[]',
  review_comment TEXT NOT NULL DEFAULT '',
  device_info TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  reviewed_at TEXT,
  UNIQUE(task_id, local_id)
);
CREATE TABLE IF NOT EXISTS collection_batches(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  tenant_id INTEGER,
  assignment_mode TEXT NOT NULL DEFAULT 'public',
  dialect TEXT NOT NULL DEFAULT '',
  province TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  district TEXT NOT NULL DEFAULT '',
  scenario TEXT NOT NULL DEFAULT '',
  recommended_seconds REAL NOT NULL DEFAULT 15,
  copies_required INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'open',
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_batch_items(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id INTEGER NOT NULL,
  position INTEGER NOT NULL,
  prompt_text TEXT NOT NULL,
  standardized_text TEXT NOT NULL DEFAULT '',
  UNIQUE(batch_id,position)
);
CREATE TABLE IF NOT EXISTS collection_assignments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(batch_id,user_id)
);
CREATE INDEX IF NOT EXISTS idx_collection_tasks_user ON collection_tasks(user_id,status);
CREATE INDEX IF NOT EXISTS idx_collection_assignments_user ON collection_assignments(user_id,status);
CREATE INDEX IF NOT EXISTS idx_collection_recordings_user ON collection_recordings(user_id,created_at);
CREATE INDEX IF NOT EXISTS idx_collection_recordings_hash ON collection_recordings(sha256);
"""

DEMO_SCRIPTS = [
    ("日常生活", "今朝天气蛮好，阿拉一道去公园里向走走。", "今天天气很好，我们一起去公园里走走。"),
    ("出行问路", "请问到最近的地铁站，从这里怎么走？", "请问到最近的地铁站，从这里怎么走？"),
    ("家庭生活", "晚饭已经准备好了，等家里人回来一起吃。", "晚饭已经准备好了，等家里人回来一起吃。"),
    ("市集购物", "这个青菜多少钱一斤？给我称两斤。", "这个青菜多少钱一斤？给我称两斤。"),
    ("时间数字", "会议定在十一月十五日下午两点半，请不要迟到。", "会议定在十一月十五日下午两点半，请不要迟到。"),
    ("天气生活", "明天可能下雨，出门记得带伞，路上慢一点。", "明天可能下雨，出门记得带伞，路上慢一点。"),
    ("工作交流", "这份资料我今天核对完，明天上午再发给你。", "这份资料我今天核对完，明天上午再发给你。"),
    ("乡情记忆", "小时候常走的这条老街，现在变得热闹多了。", "小时候常走的这条老街，现在变得热闹多了。"),
]


def init_schema() -> None:
    os.makedirs(COLLECTION_DIR, exist_ok=True)
    with db.connect() as conn:
        conn.executescript(SCHEMA)
        task_columns = {row["name"] for row in conn.execute("PRAGMA table_info(collection_tasks)").fetchall()}
        if "assignment_mode" not in task_columns:
            conn.execute("ALTER TABLE collection_tasks ADD COLUMN assignment_mode TEXT NOT NULL DEFAULT 'targeted'")
        for column in ("batch_id", "batch_item_id", "assignment_id", "item_position"):
            if column not in task_columns:
                conn.execute(f"ALTER TABLE collection_tasks ADD COLUMN {column} INTEGER")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_collection_tasks_batch ON collection_tasks(batch_id,status)")
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_collection_tasks_assignment_item"
            " ON collection_tasks(assignment_id,batch_item_id) WHERE assignment_id IS NOT NULL"
        )
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_collection_tasks_batch_item_user"
            " ON collection_tasks(batch_item_id,user_id) WHERE batch_item_id IS NOT NULL"
        )
        profile_columns = {row["name"] for row in conn.execute("PRAGMA table_info(collection_profiles)").fetchall()}
        if "avatar_path" not in profile_columns:
            conn.execute("ALTER TABLE collection_profiles ADD COLUMN avatar_path TEXT NOT NULL DEFAULT ''")
        for column, definition in {
            "latitude": "REAL", "longitude": "REAL", "location_accuracy": "REAL",
            "location_address": "TEXT NOT NULL DEFAULT ''", "location_source": "TEXT NOT NULL DEFAULT ''",
            "location_updated_at": "TEXT",
        }.items():
            if column not in profile_columns:
                conn.execute(f"ALTER TABLE collection_profiles ADD COLUMN {column} {definition}")
        conn.commit()
    user = db.row("SELECT * FROM users WHERE username='wangmin'")
    if not user:
        return
    db.execute(
        "INSERT OR IGNORE INTO collection_profiles(user_id,speaker_code,gender,age_group,occupation,"
        "province,city,district,dialect,qualification_status,consent_given,target_seconds,updated_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,'approved',1,7200,?)",
        (user["id"], f"SPK{user['id']:06d}", "female", "young", "演示发音人",
         "上海市", "上海市", "青浦区", "吴语", db.now()),
    )
    for index, (scenario, prompt, standard) in enumerate(DEMO_SCRIPTS, 1):
        db.execute(
            "INSERT OR IGNORE INTO collection_tasks(task_no,user_id,tenant_id,dialect,province,city,district,"
            "scenario,prompt_text,standardized_text,status,recommended_seconds,created_at,updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,'pending',15,?,?)",
            (f"YJSH-DEMO-{index:03d}", user["id"], user.get("tenant_id"), "吴语", "上海市", "上海市", "青浦区",
             scenario, prompt, standard, db.now(), db.now()),
        )


def current_collector(request: Request) -> dict:
    authorization = request.headers.get("authorization") or ""
    if authorization.lower().startswith("bearer "):
        token = authorization.split(" ", 1)[1].strip()
        user = auth.user_by_token(token)
        if not user or user["status"] != "active":
            raise HTTPException(401, "登录已失效，请重新登录")
        user.pop("session_tenant_id", None)
        return user
    return auth.current_user(request)


def _profile(user_id: int) -> dict:
    profile = db.row("SELECT * FROM collection_profiles WHERE user_id=?", (user_id,))
    if profile:
        return profile
    db.execute(
        "INSERT INTO collection_profiles(user_id,speaker_code,updated_at) VALUES(?,?,?)",
        (user_id, f"SPK{user_id:06d}", db.now()),
    )
    return db.row("SELECT * FROM collection_profiles WHERE user_id=?", (user_id,))


def _profile_out(profile: dict) -> dict:
    return {
        "speakerCode": profile["speaker_code"],
        "gender": profile["gender"],
        "ageGroup": profile["age_group"],
        "occupation": profile["occupation"],
        "province": profile["province"],
        "city": profile["city"],
        "district": profile["district"],
        "dialect": profile["dialect"],
        "qualificationStatus": profile["qualification_status"],
        "qualificationLabel": QUALIFICATION_LABELS.get(profile["qualification_status"], "待审核"),
        "consentGiven": bool(profile["consent_given"]),
        "targetSeconds": profile["target_seconds"],
        "avatarUrl": "/api/collection/profile/avatar" if profile.get("avatar_path") else "",
        "location": {
            "latitude": profile["latitude"], "longitude": profile["longitude"],
            "accuracy": profile["location_accuracy"], "address": profile["location_address"],
            "source": profile["location_source"], "updatedAt": profile["location_updated_at"],
        } if profile.get("latitude") is not None else None,
    }


REQUIRED_CLAIM_PROFILE_FIELDS = {
    "gender": "性别", "age_group": "年龄段", "province": "省份",
    "city": "城市", "district": "区县", "dialect": "主要方言",
}


def _assert_claim_profile(profile: dict) -> None:
    if not profile["consent_given"]:
        raise HTTPException(403, "请先在个人中心完成采集授权，再领取公开任务")
    missing = [label for field, label in REQUIRED_CLAIM_PROFILE_FIELDS.items() if not str(profile[field] or "").strip()]
    if missing:
        raise HTTPException(403, f"请先补全发音人资料：{'、'.join(missing)}")


def _issues(raw: str) -> list[dict]:
    try:
        value = json.loads(raw or "[]")
        return value if isinstance(value, list) else []
    except (TypeError, ValueError):
        return []


def _recording_out(recording: dict | None, include_audio: bool = False) -> dict | None:
    if not recording:
        return None
    result = {
        "id": recording["id"],
        "localId": recording["local_id"],
        "duration": round(recording["duration"], 3),
        "sampleRate": recording["sample_rate"],
        "bitDepth": recording["bit_depth"],
        "channels": recording["channels"],
        "fileSize": recording["file_size"],
        "sha256": recording["sha256"],
        "status": recording["status"],
        "issues": _issues(recording["qc_issues"]),
        "reviewComment": recording["review_comment"],
        "createdAt": recording["created_at"],
    }
    if include_audio:
        result["audioUrl"] = f"/api/collection/admin/recordings/{recording['id']}/audio"
    return result


def _latest_recording(task_id: int) -> dict | None:
    return db.row("SELECT * FROM collection_recordings WHERE task_id=? ORDER BY id DESC LIMIT 1", (task_id,))


def _task_out(task: dict) -> dict:
    region = " · ".join(x for x in (task["province"], task["city"], task["district"]) if x)
    return {
        "id": task["id"],
        "taskNo": task["task_no"],
        "dialect": task["dialect"],
        "province": task["province"],
        "city": task["city"],
        "district": task["district"],
        "region": region,
        "scenario": task["scenario"],
        "promptText": task["prompt_text"],
        "standardizedText": task["standardized_text"],
        "status": task["status"],
        "statusLabel": STATUS_LABELS.get(task["status"], task["status"]),
        "recommendedSeconds": task["recommended_seconds"],
        "assignmentMode": task.get("assignment_mode") or "targeted",
        "batchId": task.get("batch_id"),
        "batchItemId": task.get("batch_item_id"),
        "assignmentId": task.get("assignment_id"),
        "itemPosition": task.get("item_position"),
        "claimable": task["user_id"] == 0 and task["status"] == "pending",
        "updatedAt": task["updated_at"],
        "recording": _recording_out(_latest_recording(task["id"])),
    }


def _owned_task(task_id: int, user: dict) -> dict:
    task = db.row("SELECT * FROM collection_tasks WHERE id=?", (task_id,))
    if not task or task["user_id"] != user["id"]:
        raise HTTPException(404, "采集任务不存在")
    return task


@router.post("/auth/login")
def login(body: dict, request: Request):
    username = str(body.get("username") or "").strip()
    password = str(body.get("password") or "")
    user = db.row("SELECT * FROM users WHERE username=?", (username,))
    if not user or not db.verify_password(password, user["password_hash"]):
        db.security_event("collection_login_failed", "warning", actor=username,
                          ip=auth.client_ip(request), detail="小程序账号或密码错误")
        raise HTTPException(401, "账号或密码错误")
    if user["status"] != "active":
        raise HTTPException(403, "账号已停用")
    token = auth.create_session(user["id"])
    db.log(user["id"], "collection_login", "miniapp", "XR方言留声机小程序登录")
    return {
        "accessToken": token,
        "tokenType": "Bearer",
        "expiresIn": auth.SESSION_TTL_HOURS * 3600,
        "user": {"id": user["id"], "name": user["name"], "username": user["username"]},
        "profile": _profile_out(_profile(user["id"])),
    }


@router.post("/auth/wechat")
def wechat_login(body: dict):
    code = str(body.get("code") or "").strip()
    if not code or len(code) > 256:
        raise HTTPException(400, "微信登录凭证无效")
    appid = os.getenv("WX_MINIPROGRAM_APPID", "wxd4086674e6caa037")
    secret = os.getenv("WX_MINIPROGRAM_SECRET", "")
    if not secret:
        raise HTTPException(503, "服务端尚未配置微信小程序 AppSecret")
    query = urllib.parse.urlencode({"appid": appid, "secret": secret, "js_code": code,
                                    "grant_type": "authorization_code"})
    try:
        with urllib.request.urlopen("https://api.weixin.qq.com/sns/jscode2session?" + query, timeout=10) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, ValueError) as exc:
        raise HTTPException(502, "微信登录服务暂时不可用") from exc
    openid = str(payload.get("openid") or "")
    if not openid:
        raise HTTPException(401, f"微信登录失败：{payload.get('errmsg') or '凭证已失效'}")
    username = "wx_" + openid
    user = db.row("SELECT * FROM users WHERE username=?", (username,))
    if not user:
        user_id = db.execute(
            "INSERT INTO users(username,name,password_hash,platform_role,status,created_at,user_source,org_id)"
            " VALUES(?,?,?,'annotator','active',?,'external',(SELECT id FROM orgs WHERE code='external-speakers'))",
            (username, "方言发音人", db.hash_password(uuid.uuid4().hex), db.now()),
        )
        db.execute(
            "INSERT OR IGNORE INTO tenant_members(tenant_id,user_id,member_role,status,org_id,team_id,created_at)"
            " SELECT 1,?,'external_speaker','active',org_id,NULL,? FROM users WHERE id=?",
            (user_id, db.now(), user_id),
        )
        user = db.row("SELECT * FROM users WHERE id=?", (user_id,))
        _profile(user_id)
    if user["status"] != "active":
        raise HTTPException(403, "账号已停用")
    token = auth.create_session(user["id"])
    db.log(user["id"], "collection_wechat_login", "miniapp", "微信用户登录")
    return {"accessToken": token, "tokenType": "Bearer", "expiresIn": auth.SESSION_TTL_HOURS * 3600,
            "user": {"id": user["id"], "name": user["name"], "username": user["username"]},
            "profile": _profile_out(_profile(user["id"]))}


@router.post("/auth/logout")
def logout(request: Request, user: dict = Depends(current_collector)):
    authorization = request.headers.get("authorization") or ""
    if authorization.lower().startswith("bearer "):
        auth.destroy_session(authorization.split(" ", 1)[1].strip())
    return {"ok": True}


@router.get("/overview")
def overview(user: dict = Depends(current_collector)):
    profile = _profile(user["id"])
    counts = {status: 0 for status in TASK_STATUSES}
    for row in db.rows("SELECT status,COUNT(*) count FROM collection_tasks WHERE user_id=? GROUP BY status", (user["id"],)):
        counts[row["status"]] = row["count"]
    approved = db.row(
        "SELECT COALESCE(SUM(duration),0) seconds FROM collection_recordings WHERE user_id=? AND status='approved'",
        (user["id"],),
    )["seconds"]
    reviewing = db.row(
        "SELECT COALESCE(SUM(duration),0) seconds FROM collection_recordings WHERE user_id=? AND status='reviewing'",
        (user["id"],),
    )["seconds"]
    next_task = db.row(
        "SELECT * FROM collection_tasks WHERE user_id=? AND status IN ('rejected','pending')"
        " ORDER BY CASE status WHEN 'rejected' THEN 0 ELSE 1 END,id LIMIT 1",
        (user["id"],),
    )
    target = profile["target_seconds"] or 7200
    return {
        "user": {"id": user["id"], "name": user["name"],
                 "avatarUrl": "/api/collection/profile/avatar" if profile.get("avatar_path") else ""},
        "profile": _profile_out(profile),
        "stats": {
            "approvedSeconds": round(approved, 3),
            "reviewingSeconds": round(reviewing, 3),
            "targetSeconds": target,
            "progress": min(100, round(approved * 100 / target, 1)) if target else 0,
            "taskCounts": counts,
            "totalTasks": sum(counts.values()),
        },
        "nextTask": _task_out(next_task) if next_task else None,
    }


@router.get("/tasks")
def tasks(status: str = "all", scope: str = "mine", user: dict = Depends(current_collector)):
    if scope == "hall":
        clauses = ["user_id=0", "assignment_mode='public'", "status='pending'"]
        args: list[Any] = []
    elif scope == "mine":
        clauses = ["user_id=?"]
        args = [user["id"]]
    else:
        raise HTTPException(400, "不支持的任务范围")
    if scope == "mine" and status == "todo":
        clauses.append("status IN ('pending','rejected')")
    elif scope == "mine" and status in TASK_STATUSES:
        clauses.append("status=?")
        args.append(status)
    elif scope == "mine" and status != "all":
        raise HTTPException(400, "不支持的任务状态")
    rows = db.rows(
        "SELECT * FROM collection_tasks WHERE " + " AND ".join(clauses) +
        " ORDER BY CASE status WHEN 'rejected' THEN 0 WHEN 'pending' THEN 1 WHEN 'submitted' THEN 2 ELSE 3 END,id",
        tuple(args),
    )
    return {"items": [_task_out(task) for task in rows], "total": len(rows)}


@router.get("/public/tasks")
def public_guest_tasks():
    rows = db.rows(
        "SELECT * FROM collection_tasks WHERE user_id=0 AND assignment_mode='public' AND status='pending'"
        " ORDER BY id DESC LIMIT 100"
    )
    return {"items": [_task_out(task) for task in rows], "total": len(rows)}


@router.post("/tasks/{task_id}/claim")
def claim_task(task_id: int, user: dict = Depends(current_collector)):
    profile = _profile(user["id"])
    _assert_claim_profile(profile)
    task = db.row("SELECT * FROM collection_tasks WHERE id=? AND assignment_mode='public'", (task_id,))
    if not task:
        raise HTTPException(404, "公开采集任务不存在")
    if task["user_id"] == user["id"]:
        return {"task": _task_out(task)}
    with db.connect() as conn:
        cur = conn.execute(
            "UPDATE collection_tasks SET user_id=?,updated_at=? WHERE id=? AND user_id=0 AND status='pending'",
            (user["id"], db.now(), task_id),
        )
        conn.commit()
    if not cur.rowcount:
        raise HTTPException(409, "这条公开任务刚被其他发音人领取，请刷新任务大厅")
    db.log(user["id"], "collection_claim", str(task_id), task["task_no"])
    return {"task": _task_out(_owned_task(task_id, user))}


def _assignment_counts(assignment_id: int) -> dict:
    counts = {status: 0 for status in TASK_STATUSES}
    rows = db.rows(
        "SELECT status,COUNT(*) count FROM collection_tasks WHERE assignment_id=? GROUP BY status",
        (assignment_id,),
    )
    for row in rows:
        counts[row["status"]] = row["count"]
    counts["total"] = sum(counts.values())
    return counts


def _batch_item_counts(batch_id: int) -> list[dict]:
    return db.rows(
        "SELECT bi.id,bi.position,bi.prompt_text,bi.standardized_text,bi.transcript,bi.reference_seconds,"
        " bi.entity,bi.source_row,"
        " COUNT(CASE WHEN t.status='approved' THEN 1 END) approved_count,"
        " COUNT(CASE WHEN t.status='submitted' THEN 1 END) submitted_count,"
        " COUNT(CASE WHEN t.status='rejected' THEN 1 END) rejected_count,"
        " COUNT(CASE WHEN t.status='pending' THEN 1 END) pending_count"
        " FROM collection_batch_items bi LEFT JOIN collection_tasks t ON t.batch_item_id=bi.id"
        " WHERE bi.batch_id=? GROUP BY bi.id ORDER BY bi.position",
        (batch_id,),
    )


def _refresh_assignment_and_batch(assignment_id: int | None) -> None:
    if not assignment_id:
        return
    assignment = db.row("SELECT * FROM collection_assignments WHERE id=?", (assignment_id,))
    if not assignment:
        return
    counts = _assignment_counts(assignment_id)
    if counts["total"] and counts["approved"] == counts["total"]:
        assignment_status = "completed"
    elif counts["total"] and not counts["pending"] and not counts["rejected"]:
        assignment_status = "submitted"
    else:
        assignment_status = "active"
    now = db.now()
    db.execute(
        "UPDATE collection_assignments SET status=?,updated_at=? WHERE id=?",
        (assignment_status, now, assignment_id),
    )
    batch = db.row("SELECT * FROM collection_batches WHERE id=?", (assignment["batch_id"],))
    items = _batch_item_counts(batch["id"])
    complete = bool(items) and all(item["approved_count"] >= batch["copies_required"] for item in items)
    if complete and batch["status"] == "open":
        db.execute("UPDATE collection_batches SET status='completed',updated_at=? WHERE id=?", (now, batch["id"]))


def _create_assignment(conn, batch: dict, user_id: int) -> tuple[int, bool]:
    existing = conn.execute(
        "SELECT id FROM collection_assignments WHERE batch_id=? AND user_id=?",
        (batch["id"], user_id),
    ).fetchone()
    if existing:
        return existing["id"], False
    now = db.now()
    cur = conn.execute(
        "INSERT INTO collection_assignments(batch_id,user_id,status,created_at,updated_at)"
        " VALUES(?,?,'active',?,?)",
        (batch["id"], user_id, now, now),
    )
    assignment_id = cur.lastrowid
    speaker = conn.execute("SELECT tenant_id FROM users WHERE id=?", (user_id,)).fetchone()
    items = conn.execute(
        "SELECT * FROM collection_batch_items WHERE batch_id=? ORDER BY position",
        (batch["id"],),
    ).fetchall()
    for item in items:
        conn.execute(
            "INSERT INTO collection_tasks(task_no,user_id,tenant_id,dialect,province,city,district,scenario,"
            " prompt_text,standardized_text,status,recommended_seconds,created_at,updated_at,assignment_mode,"
            " batch_id,batch_item_id,assignment_id,item_position)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,?)",
            (f"{batch['batch_no']}-U{user_id:06d}-{item['position']:04d}", user_id,
             speaker["tenant_id"] or batch["tenant_id"] if speaker else batch["tenant_id"], batch["dialect"], batch["province"],
             batch["city"], batch["district"], batch["scenario"], item["prompt_text"], item["standardized_text"],
             item["reference_seconds"] if "reference_seconds" in item.keys() and item["reference_seconds"]
             else batch["recommended_seconds"], now, now, batch["assignment_mode"], batch["id"], item["id"],
             assignment_id, item["position"]),
        )
    return assignment_id, True


def _batch_out(batch: dict, user_id: int | None = None) -> dict:
    items = _batch_item_counts(batch["id"])
    counts = {status: sum(item[f"{status}_count"] for item in items) for status in TASK_STATUSES}
    claimed_seats = db.row(
        "SELECT COUNT(*) count FROM collection_assignments WHERE batch_id=?",
        (batch["id"],),
    )["count"]
    target = len(items) * batch["copies_required"]
    remaining = max(0, batch["copies_required"] - claimed_seats) if batch["status"] == "open" else 0
    assignment = db.row(
        "SELECT id FROM collection_assignments WHERE batch_id=? AND user_id=?",
        (batch["id"], user_id),
    ) if user_id is not None else None
    region = " · ".join(x for x in (batch["province"], batch["city"], batch["district"]) if x)
    import_group_id = batch.get("import_group_id")
    source_import = db.row("SELECT import_id FROM collection_import_groups WHERE id=?", (import_group_id,)) if import_group_id else None
    release = db.row("SELECT id,release_no FROM collection_releases WHERE id=?", (batch.get("release_id"),)) if batch.get("release_id") else None
    vendor_link = db.row("SELECT * FROM collection_vendor_batches WHERE batch_id=?", (batch["id"],))
    if batch["status"] == "completed":
        status_label = "已完成"
    elif counts["rejected"]:
        status_label = "待返修"
    elif not counts["pending"] and counts["submitted"]:
        status_label = "质检中"
    else:
        status_label = "采集中"
    return {
        "id": batch["id"], "batchId": batch["id"], "batchNo": batch["batch_no"], "taskNo": batch["batch_no"],
        "vendorProjectId": vendor_link["project_id"] if vendor_link else None,
        "vendorDeliveryBatchId": vendor_link["delivery_batch_id"] if vendor_link else None,
        "vendorUrl": f"{VENDOR_PUBLIC_URL}/vendor/project/{vendor_link['project_id']}/acceptance" if vendor_link else "",
        "importGroupId": import_group_id, "sourceImportId": source_import["import_id"] if source_import else None,
        "releaseId": release["id"] if release else None, "releaseNo": release["release_no"] if release else None,
        "createdAt": batch["created_at"],
        "title": batch["title"], "assignmentMode": batch["assignment_mode"],
        "eligibilityMode": batch.get("eligibility_mode") or "open", "dialect": batch["dialect"],
        "province": batch["province"], "city": batch["city"], "district": batch["district"], "region": region,
        "scenario": batch["scenario"], "recommendedSeconds": batch["recommended_seconds"],
        "copiesRequired": batch["copies_required"], "textCount": len(items), "targetRecordings": target,
        "approvedRecordings": counts["approved"], "taskCounts": counts,
        "completionPercent": min(100, round(counts["approved"] * 100 / target, 1)) if target else 0,
        "claimedSeats": claimed_seats, "remainingSeats": remaining,
        "status": batch["status"], "statusLabel": status_label,
        "assignmentId": assignment["id"] if assignment else None,
        "claimable": bool(user_id is not None and batch["assignment_mode"] == "public" and not assignment
                          and batch["status"] == "open" and remaining),
        "updatedAt": batch["updated_at"],
    }


def _assignment_out(assignment: dict, include_tasks: bool = False) -> dict:
    batch = db.row("SELECT * FROM collection_batches WHERE id=?", (assignment["batch_id"],))
    result = _batch_out(batch, assignment["user_id"])
    counts = _assignment_counts(assignment["id"])
    if counts["total"] and counts["approved"] == counts["total"]:
        status = "approved"
    elif counts["rejected"]:
        status = "rejected"
    elif counts["total"] and not counts["pending"] and not counts["rejected"]:
        status = "submitted"
    else:
        status = "pending"
    next_task = db.row(
        "SELECT id FROM collection_tasks WHERE assignment_id=? AND status IN ('rejected','pending')"
        " ORDER BY CASE status WHEN 'rejected' THEN 0 ELSE 1 END,item_position,id LIMIT 1",
        (assignment["id"],),
    )
    result.update({
        "id": assignment["id"], "assignmentId": assignment["id"], "userId": assignment["user_id"],
        "status": status, "assignmentStatus": assignment["status"], "statusLabel": STATUS_LABELS[status],
        "progress": counts, "nextTaskId": next_task["id"] if next_task else None,
        "promptText": f"共 {counts['total']} 条文本，需全部完成录制并通过质检",
    })
    if include_tasks:
        tasks = db.rows(
            "SELECT * FROM collection_tasks WHERE assignment_id=? ORDER BY item_position,id",
            (assignment["id"],),
        )
        result["tasks"] = [_task_out(task) for task in tasks]
    return result


def _batch_eligible(batch: dict, profile: dict) -> bool:
    if "import_group_id" not in batch.keys() or not batch["import_group_id"]:
        return True
    if "eligibility_mode" in batch.keys() and batch["eligibility_mode"] == "open":
        return True
    if profile["qualification_status"] != "approved":
        return False
    return all(not batch[field] or profile[field] == batch[field]
               for field in ("dialect", "province", "city", "district"))


@router.get("/public/batches")
def public_guest_batches():
    rows = db.rows(
        "SELECT * FROM collection_batches WHERE assignment_mode='public' AND status='open' ORDER BY id DESC LIMIT 100"
    )
    return {"items": [_batch_out(batch) for batch in rows], "total": len(rows)}


@router.get("/batches")
def public_batches(user: dict = Depends(current_collector)):
    profile = _profile(user["id"])
    rows = db.rows(
        "SELECT * FROM collection_batches WHERE assignment_mode='public' AND status='open' ORDER BY id DESC LIMIT 100"
    )
    rows = [batch for batch in rows if _batch_eligible(batch, profile)]
    return {"items": [_batch_out(batch, user["id"]) for batch in rows], "total": len(rows)}


@router.post("/batches/{batch_id}/claim")
def claim_batch(batch_id: int, user: dict = Depends(current_collector)):
    profile = _profile(user["id"])
    _assert_claim_profile(profile)
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        batch = conn.execute(
            "SELECT * FROM collection_batches WHERE id=? AND assignment_mode='public'",
            (batch_id,),
        ).fetchone()
        if not batch:
            raise HTTPException(404, "公开采集批次不存在")
        existing = conn.execute(
            "SELECT id FROM collection_assignments WHERE batch_id=? AND user_id=?",
            (batch_id, user["id"]),
        ).fetchone()
        if existing:
            assignment_id, created = existing["id"], False
        else:
            if not _batch_eligible(batch, profile):
                raise HTTPException(403, "该语料包批次仅面向方言和地区匹配且已认证的发音人")
            if batch["status"] != "open":
                raise HTTPException(409, "该采集批次已完成，不能继续领取")
            claimed = conn.execute(
                "SELECT COUNT(*) count FROM collection_assignments WHERE batch_id=?",
                (batch_id,),
            ).fetchone()["count"]
            if claimed >= batch["copies_required"]:
                raise HTTPException(409, "该批次的领取名额已满")
            assignment_id, created = _create_assignment(conn, batch, user["id"])
        conn.commit()
    if created:
        db.log(user["id"], "collection_batch_claim", str(batch_id), batch["batch_no"])
    assignment = db.row("SELECT * FROM collection_assignments WHERE id=?", (assignment_id,))
    return {"assignment": _assignment_out(assignment), "created": created}


@router.get("/assignments")
def my_assignments(user: dict = Depends(current_collector)):
    rows = db.rows(
        "SELECT * FROM collection_assignments WHERE user_id=? ORDER BY id DESC LIMIT 100",
        (user["id"],),
    )
    return {"items": [_assignment_out(assignment) for assignment in rows], "total": len(rows)}


@router.get("/assignments/{assignment_id}")
def assignment_detail(assignment_id: int, user: dict = Depends(current_collector)):
    assignment = db.row(
        "SELECT * FROM collection_assignments WHERE id=? AND user_id=?",
        (assignment_id, user["id"]),
    )
    if not assignment:
        raise HTTPException(404, "个人采集任务不存在")
    return {"assignment": _assignment_out(assignment, include_tasks=True)}


@router.get("/tasks/{task_id}")
def task_detail(task_id: int, user: dict = Depends(current_collector)):
    return {"task": _task_out(_owned_task(task_id, user))}


@router.put("/profile")
def update_profile(body: dict, user: dict = Depends(current_collector)):
    profile = _profile(user["id"])
    allowed = {
        "gender": "gender", "ageGroup": "age_group", "occupation": "occupation",
        "province": "province", "city": "city", "district": "district", "dialect": "dialect",
    }
    values: dict[str, str] = {}
    for key, column in allowed.items():
        if key in body:
            value = str(body.get(key) or "").strip()
            if len(value) > 80:
                raise HTTPException(400, "发音人资料字段过长")
            values[column] = value
    if "consentGiven" in body:
        values["consent_given"] = 1 if body.get("consentGiven") else 0
    if values.get("gender", profile["gender"]) not in ("", "male", "female"):
        raise HTTPException(400, "性别字段不正确")
    if values.get("age_group", profile["age_group"]) not in ("", "young", "middle", "senior"):
        raise HTTPException(400, "年龄段字段不正确")
    assignments = ",".join(f"{key}=?" for key in (*values, "updated_at"))
    db.execute(
        f"UPDATE collection_profiles SET {assignments} WHERE user_id=?",
        (*values.values(), db.now(), user["id"]),
    )
    if "nickname" in body:
        nickname = str(body.get("nickname") or "").strip()
        if not nickname or len(nickname) > 40:
            raise HTTPException(400, "昵称长度应为 1～40 个字符")
        db.execute("UPDATE users SET name=? WHERE id=?", (nickname, user["id"]))
    db.log(user["id"], "collection_profile", str(user["id"]), "更新发音人资料与授权")
    return {"profile": _profile_out(_profile(user["id"]))}


@router.post("/profile/location")
def update_location(body: dict, user: dict = Depends(current_collector)):
    try:
        latitude = float(body.get("latitude"))
        longitude = float(body.get("longitude"))
        accuracy = max(0.0, float(body.get("accuracy") or 0))
    except (TypeError, ValueError) as exc:
        raise HTTPException(400, "定位坐标或精度格式不正确") from exc
    if not -90 <= latitude <= 90 or not -180 <= longitude <= 180:
        raise HTTPException(400, "定位坐标超出有效范围")
    address = str(body.get("address") or "").strip()
    if len(address) > 200:
        raise HTTPException(400, "定位地址不能超过 200 字")
    now = db.now()
    db.execute(
        "UPDATE collection_profiles SET latitude=?,longitude=?,location_accuracy=?,location_address=?,"
        "location_source='wx_gps',location_updated_at=?,updated_at=? WHERE user_id=?",
        (latitude, longitude, accuracy, address, now, now, user["id"]),
    )
    db.log(user["id"], "collection_location", str(user["id"]), "更新微信定位")
    return {"profile": _profile_out(_profile(user["id"]))}


@router.post("/profile/avatar")
async def upload_avatar(file: UploadFile = File(...), user: dict = Depends(current_collector)):
    content = await file.read(2 * 1024 * 1024 + 1)
    if len(content) > 2 * 1024 * 1024:
        raise HTTPException(413, "头像不能超过 2MB")
    if content.startswith(b"\x89PNG\r\n\x1a\n"):
        extension, media_type = ".png", "image/png"
    elif content.startswith(b"\xff\xd8\xff"):
        extension, media_type = ".jpg", "image/jpeg"
    else:
        raise HTTPException(400, "头像仅支持 JPG 或 PNG 图片")
    avatar_dir = os.path.join(COLLECTION_DIR, "avatars")
    os.makedirs(avatar_dir, exist_ok=True)
    path = os.path.join(avatar_dir, uuid.uuid4().hex + extension)
    with open(path, "wb") as output:
        output.write(content)
    profile = _profile(user["id"])
    db.execute("UPDATE collection_profiles SET avatar_path=?,updated_at=? WHERE user_id=?",
               (path, db.now(), user["id"]))
    old_path = profile.get("avatar_path")
    if old_path and old_path != path and os.path.isfile(old_path):
        os.remove(old_path)
    return {"profile": _profile_out(_profile(user["id"])), "avatarUrl": "/api/collection/profile/avatar",
            "mediaType": media_type}


@router.get("/profile/avatar")
def profile_avatar(request: Request, token: str = ""):
    if token:
        user = auth.user_by_token(token)
        if not user or user["status"] != "active":
            raise HTTPException(401, "登录已失效")
    else:
        user = current_collector(request)
    profile = _profile(user["id"])
    path = profile.get("avatar_path") or ""
    if not path or not os.path.isfile(path):
        raise HTTPException(404, "尚未上传头像")
    return FileResponse(path)


def _silence_issues(frames: bytes, sample_rate: int, sample_width: int, peak: int) -> list[dict]:
    if sample_width not in (2, 3, 4) or not frames:
        return []
    frame_samples = max(1, int(sample_rate * 0.01))
    frame_bytes = frame_samples * sample_width
    threshold = max(80, int(peak * 0.02))
    active = []
    for offset in range(0, len(frames), frame_bytes):
        fragment = frames[offset:offset + frame_bytes]
        if len(fragment) < sample_width:
            continue
        active.append(audioop.rms(fragment, sample_width) >= threshold)
    if not any(active):
        return [{"code": "silent_audio", "level": "error", "message": "未检测到有效人声，请在安静环境中重新录制"}]
    first = active.index(True)
    last = len(active) - 1 - active[::-1].index(True)
    leading = first * 10
    trailing = (len(active) - last - 1) * 10
    issues = []
    if leading < 100 or leading > 500:
        issues.append({"code": "leading_silence", "level": "warning",
                       "message": f"句首静音约 {leading}ms，建议保持在 100～500ms"})
    if trailing < 100 or trailing > 500:
        issues.append({"code": "trailing_silence", "level": "warning",
                       "message": f"句尾静音约 {trailing}ms，建议保持在 100～500ms"})
    return issues


def inspect_wav(path: str) -> dict:
    try:
        with wave.open(path, "rb") as wav:
            channels = wav.getnchannels()
            sample_rate = wav.getframerate()
            sample_width = wav.getsampwidth()
            frames_count = wav.getnframes()
            compression = wav.getcomptype()
            duration = frames_count / sample_rate if sample_rate else 0
            frames = wav.readframes(frames_count)
    except (wave.Error, EOFError, OSError) as exc:
        raise HTTPException(400, "文件不是有效的 PCM WAV 音频") from exc
    issues = []
    if compression != "NONE":
        issues.append({"code": "not_pcm", "level": "error", "message": "音频必须使用无损 PCM 编码"})
    if channels != 1:
        issues.append({"code": "channels", "level": "error", "message": "交付音频必须为单声道、单发音人"})
    if sample_rate < 16000:
        issues.append({"code": "sample_rate", "level": "error", "message": "采样率不能低于 16000Hz"})
    if sample_width * 8 < 16:
        issues.append({"code": "bit_depth", "level": "error", "message": "音频位深不能低于 16bit"})
    if duration < MIN_DURATION:
        issues.append({"code": "too_short", "level": "error", "message": "有效录音不能少于 2 秒"})
    if duration > MAX_DURATION:
        issues.append({"code": "too_long", "level": "error", "message": "单段录音不能超过 60 秒"})
    peak = audioop.max(frames, sample_width) if frames and sample_width in (2, 3, 4) else 0
    if peak < 80:
        issues.append({"code": "silent_audio", "level": "error", "message": "未检测到有效人声，请重新录制"})
    else:
        issues.extend(_silence_issues(frames, sample_rate, sample_width, peak))
    return {
        "duration": round(duration, 3), "sampleRate": sample_rate, "bitDepth": sample_width * 8,
        "channels": channels, "issues": issues,
    }


def _reading_issues(task: dict, duration: float) -> list[dict]:
    if duration <= 0:
        return []
    issues = []
    text_length = len(re.sub(r"\s+", "", task["prompt_text"] or ""))
    rate = text_length / duration
    if text_length >= 30 and rate > 8:
        issues.append({"code": "text_reading_too_fast", "level": "error",
                       "message": f"文本约 {text_length} 字，录音仅 {duration:.2f} 秒（{rate:.1f} 字/秒），疑似漏读或录音不完整"})
    reference = None
    if task.get("batch_item_id"):
        item = db.row("SELECT reference_seconds FROM collection_batch_items WHERE id=?", (task["batch_item_id"],))
        if item and item["reference_seconds"]:
            reference = item["reference_seconds"]
        elif task["recommended_seconds"] >= 20:
            reference = task["recommended_seconds"]
    if reference:
        ratio = duration / reference
        if reference >= 8 and ratio < 0.25:
            issues.append({"code": "reference_duration_mismatch", "level": "error",
                           "message": f"参考时长 {reference:g} 秒，实际仅 {duration:.2f} 秒（{ratio:.0%}），疑似漏读或录音不完整"})
        elif reference >= 5 and (ratio < 0.5 or ratio > 2):
            issues.append({"code": "reference_duration_warning", "level": "warning",
                           "message": f"参考时长 {reference:g} 秒，实际 {duration:.2f} 秒，请重点核对是否完整朗读"})
    return issues


@router.post("/recordings")
async def upload_recording(
    task_id: int = Form(...),
    local_id: str = Form(...),
    device_info: str = Form("{}"),
    file: UploadFile = File(...),
    user: dict = Depends(current_collector),
):
    task = _owned_task(task_id, user)
    if not re.fullmatch(r"[A-Za-z0-9_-]{6,80}", local_id or ""):
        raise HTTPException(400, "本地录音标识不正确")
    existing = db.row(
        "SELECT * FROM collection_recordings WHERE task_id=? AND user_id=? AND local_id=?",
        (task_id, user["id"], local_id),
    )
    if existing:
        return {"recording": _recording_out(existing), "task": _task_out(_owned_task(task_id, user)), "idempotent": True}
    if task["status"] not in ("pending", "rejected"):
        raise HTTPException(409, "当前任务已提交或已完成，请刷新后再试")
    profile = _profile(user["id"])
    if task.get("assignment_mode") != "public" and profile["qualification_status"] != "approved":
        raise HTTPException(403, "定向采集任务需要发音人资格审核通过")
    if not profile["consent_given"]:
        raise HTTPException(403, "请先在个人中心完成数据采集合规授权")
    try:
        parsed_device = json.loads(device_info or "{}")
        if not isinstance(parsed_device, dict):
            raise ValueError
    except ValueError as exc:
        raise HTTPException(400, "设备信息格式不正确") from exc
    recording_dir = COLLECTION_DIR
    if task.get("batch_item_id"):
        source = db.row(
            "SELECT i.import_no,g.group_key FROM collection_batch_items bi"
            " JOIN collection_import_items ii ON ii.id=bi.import_item_id"
            " JOIN collection_import_groups g ON g.id=ii.group_id"
            " JOIN collection_imports i ON i.id=g.import_id WHERE bi.id=?",
            (task["batch_item_id"],),
        )
        if source:
            recording_dir = os.path.join(COLLECTION_DIR, "imports", source["import_no"], "collected", source["group_key"])
    os.makedirs(recording_dir, exist_ok=True)
    filename = f"{uuid.uuid4().hex}.wav"
    path = os.path.join(recording_dir, filename)
    digest = hashlib.sha256()
    size = 0
    try:
        with open(path, "wb") as output:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_AUDIO_BYTES:
                    raise HTTPException(413, "单个音频不能超过 25MB")
                digest.update(chunk)
                output.write(chunk)
        if not size:
            raise HTTPException(400, "音频文件为空")
        metadata = inspect_wav(path)
        issues = metadata["issues"] + _reading_issues(task, metadata["duration"])
        duplicate = db.row(
            "SELECT id FROM collection_recordings WHERE user_id=? AND sha256=? LIMIT 1",
            (user["id"], digest.hexdigest()),
        )
        if duplicate:
            issues.append({"code": "duplicate_audio", "level": "error", "message": "录音内容与已有提交重复，请重新录制"})
        has_error = any(issue.get("level") == "error" for issue in issues)
        recording_status = "rejected" if has_error else "reviewing"
        task_status = "rejected" if has_error else "submitted"
        now = db.now()
        with db.connect() as conn:
            cur = conn.execute(
                "INSERT INTO collection_recordings(task_id,user_id,local_id,original_name,file_path,file_size,sha256,"
                "duration,sample_rate,bit_depth,channels,status,qc_issues,review_comment,device_info,created_at)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (task_id, user["id"], local_id, os.path.basename(file.filename or "recording.wav"), path, size,
                 digest.hexdigest(), metadata["duration"], metadata["sampleRate"], metadata["bitDepth"],
                 metadata["channels"], recording_status, json.dumps(issues, ensure_ascii=False), "",
                 json.dumps(parsed_device, ensure_ascii=False), now),
            )
            recording_id = cur.lastrowid
            conn.execute("UPDATE collection_tasks SET status=?,updated_at=? WHERE id=?", (task_status, now, task_id))
            conn.commit()
    except Exception:
        if os.path.exists(path):
            os.remove(path)
        raise
    _refresh_assignment_and_batch(task.get("assignment_id"))
    db.log(user["id"], "collection_upload", str(task_id), f"录音 {recording_id} 机检：{recording_status}")
    recording = db.row("SELECT * FROM collection_recordings WHERE id=?", (recording_id,))
    return {"recording": _recording_out(recording), "task": _task_out(_owned_task(task_id, user)), "idempotent": False}


def _assert_reviewer(user: dict) -> None:
    if user["platform_role"] not in ("platform_admin", "project_manager", "reviewer"):
        raise HTTPException(403, "仅项目管理员或质检员可执行该操作")


def _review_recording(recording_id: int, user: dict) -> dict:
    recording = db.row(
        "SELECT r.*,t.tenant_id task_tenant_id,u.name speaker_name,t.task_no,t.prompt_text,t.dialect,t.status task_status"
        " FROM collection_recordings r JOIN users u ON u.id=r.user_id JOIN collection_tasks t ON t.id=r.task_id"
        " WHERE r.id=?",
        (recording_id,),
    )
    if not recording:
        raise HTTPException(404, "录音不存在")
    if user["platform_role"] != "platform_admin" and recording["task_tenant_id"] != user.get("tenant_id"):
        raise HTTPException(403, "无权审核该发音人的录音")
    return recording


@router.get("/admin/recordings")
def review_queue(status: str = "reviewing", user: dict = Depends(current_collector)):
    _assert_reviewer(user)
    if status not in ("reviewing", "approved", "rejected", "all"):
        raise HTTPException(400, "不支持的质检状态")
    clauses = []
    args: list[Any] = []
    if status != "all":
        clauses.append("r.status=?")
        args.append(status)
    if user["platform_role"] != "platform_admin":
        clauses.append("t.tenant_id=?")
        args.append(user.get("tenant_id"))
    where = " WHERE " + " AND ".join(clauses) if clauses else ""
    rows = db.rows(
        "SELECT r.*,u.name speaker_name,t.task_no,t.prompt_text,t.dialect,t.district"
        " FROM collection_recordings r JOIN users u ON u.id=r.user_id JOIN collection_tasks t ON t.id=r.task_id" +
        where + " ORDER BY r.id DESC LIMIT 200",
        tuple(args),
    )
    items = []
    for recording in rows:
        item = _recording_out(recording, include_audio=True)
        item.update({"speakerName": recording["speaker_name"], "taskNo": recording["task_no"],
                     "promptText": recording["prompt_text"], "dialect": recording["dialect"],
                     "district": recording["district"]})
        items.append(item)
    return {"items": items, "total": len(items)}


@router.get("/admin/recordings/{recording_id}/audio")
def review_audio(recording_id: int, user: dict = Depends(current_collector)):
    _assert_reviewer(user)
    recording = _review_recording(recording_id, user)
    if not os.path.isfile(recording["file_path"]):
        raise HTTPException(404, "音频文件不存在")
    return FileResponse(recording["file_path"], media_type="audio/wav", filename=f"{recording['task_no']}.wav")


@router.post("/admin/recordings/{recording_id}/review")
def review_recording(recording_id: int, body: dict, user: dict = Depends(current_collector)):
    _assert_reviewer(user)
    recording = _review_recording(recording_id, user)
    result = str(body.get("result") or "")
    comment = str(body.get("comment") or "").strip()
    if result not in ("approved", "rejected"):
        raise HTTPException(400, "质检结论必须为 approved 或 rejected")
    if result == "rejected" and not comment:
        raise HTTPException(400, "返修时必须填写具体质检意见")
    if recording["status"] != "reviewing" or recording["task_status"] != "submitted":
        raise HTTPException(409, "该录音已完成质检，请刷新队列")
    now = db.now()
    with db.connect() as conn:
        conn.execute("UPDATE collection_recordings SET status=?,review_comment=?,reviewed_at=? WHERE id=?",
                     (result, comment, now, recording_id))
        conn.execute("UPDATE collection_tasks SET status=?,updated_at=? WHERE id=?", (result, now, recording["task_id"]))
        conn.commit()
    reviewed_task = db.row("SELECT assignment_id FROM collection_tasks WHERE id=?", (recording["task_id"],))
    _refresh_assignment_and_batch(reviewed_task["assignment_id"])
    db.notify(recording["user_id"], "方言录音质检通过" if result == "approved" else "方言录音需要返修",
              f"{recording['task_no']} · {comment or '机检与人工质检已通过'}", "collection", "")
    db.log(user["id"], "collection_review", str(recording_id), f"{result}: {comment}")
    return {"recording": _recording_out(db.row("SELECT * FROM collection_recordings WHERE id=?", (recording_id,))),
            "task": _task_out(db.row("SELECT * FROM collection_tasks WHERE id=?", (recording["task_id"],)))}


@router.post("/admin/recordings/bulk-review")
def bulk_review_recordings(body: dict, user: dict = Depends(current_collector)):
    _assert_reviewer(user)
    raw_ids = body.get("ids") if isinstance(body.get("ids"), list) else []
    try:
        recording_ids = list(dict.fromkeys(int(recording_id) for recording_id in raw_ids))
    except (TypeError, ValueError) as exc:
        raise HTTPException(400, "录音 ID 不正确") from exc
    if not recording_ids or len(recording_ids) > 200:
        raise HTTPException(400, "单次请选择 1～200 条录音")
    result = str(body.get("result") or "")
    comment = str(body.get("comment") or "").strip()
    if result not in ("approved", "rejected"):
        raise HTTPException(400, "质检结论必须为 approved 或 rejected")
    if result == "rejected" and not comment:
        raise HTTPException(400, "批量返修时必须填写具体质检意见")
    now = db.now()
    assignment_ids = set()
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        recordings = [_review_recording(recording_id, user) for recording_id in recording_ids]
        for recording in recordings:
            if recording["status"] != "reviewing" or recording["task_status"] != "submitted":
                raise HTTPException(409, f"录音 {recording['id']} 已完成质检，请刷新队列")
        for recording in recordings:
            conn.execute("UPDATE collection_recordings SET status=?,review_comment=?,reviewed_at=? WHERE id=?",
                         (result, comment, now, recording["id"]))
            conn.execute("UPDATE collection_tasks SET status=?,updated_at=? WHERE id=?",
                         (result, now, recording["task_id"]))
            task = conn.execute("SELECT assignment_id FROM collection_tasks WHERE id=?", (recording["task_id"],)).fetchone()
            if task["assignment_id"]:
                assignment_ids.add(task["assignment_id"])
        conn.commit()
    for assignment_id in assignment_ids:
        _refresh_assignment_and_batch(assignment_id)
    for recording in recordings:
        db.notify(recording["user_id"], "方言录音质检通过" if result == "approved" else "方言录音需要返修",
                  f"{recording['task_no']} · {comment or '机检与人工质检已通过'}", "collection", "")
    db.log(user["id"], "collection_bulk_review", str(len(recording_ids)), f"{result}: {comment}")
    return {"count": len(recording_ids), "ids": recording_ids, "result": result}


def _assert_manager(user: dict) -> None:
    if user["platform_role"] not in ("platform_admin", "project_manager"):
        raise HTTPException(403, "仅项目管理员可发布和管理采集任务")


def _tenant_clause(user: dict, alias: str = "u") -> tuple[str, list[Any]]:
    if user["platform_role"] == "platform_admin":
        return "", []
    return f" AND {alias}.tenant_id=?", [user.get("tenant_id")]


def _admin_task_out(task: dict) -> dict:
    result = _task_out(task)
    public = task["user_id"] == 0
    result.update({"speakerName": "公开领取" if public else task["speaker_name"],
                   "speakerUsername": "所有微信用户可领取" if public else task["speaker_username"],
                   "recordingCount": task["recording_count"]})
    return result


@router.get("/admin/overview")
def admin_overview(user: dict = Depends(current_collector)):
    _assert_reviewer(user)
    tenant_tasks, task_args = _tenant_clause(user, "t")
    counts = {status: 0 for status in TASK_STATUSES}
    rows = db.rows(
        "SELECT t.status,COUNT(*) count FROM collection_tasks t LEFT JOIN users u ON u.id=t.user_id"
        " WHERE 1=1" + tenant_tasks + " GROUP BY t.status",
        tuple(task_args),
    )
    for row in rows:
        counts[row["status"]] = row["count"]
    duration_row = db.row(
        "SELECT COALESCE(SUM(CASE WHEN r.status='approved' THEN r.duration ELSE 0 END),0) approved_seconds,"
        " COALESCE(SUM(CASE WHEN r.status='reviewing' THEN r.duration ELSE 0 END),0) reviewing_seconds"
        " FROM collection_recordings r JOIN collection_tasks t ON t.id=r.task_id WHERE 1=1" + tenant_tasks,
        tuple(task_args),
    )
    tenant_sql, tenant_args = _tenant_clause(user)
    speaker_count = db.row(
        "SELECT COUNT(*) count FROM collection_profiles p JOIN users u ON u.id=p.user_id"
        " WHERE p.qualification_status='approved'" + tenant_sql,
        tuple(tenant_args),
    )["count"]
    return {"taskCounts": counts, "totalTasks": sum(counts.values()),
            "reviewingCount": counts["submitted"], "approvedSpeakers": speaker_count,
            "approvedSeconds": round(duration_row["approved_seconds"], 3),
            "reviewingSeconds": round(duration_row["reviewing_seconds"], 3)}


@router.get("/admin/speakers")
def admin_speakers(user: dict = Depends(current_collector)):
    _assert_reviewer(user)
    tenant_sql, tenant_args = _tenant_clause(user)
    rows = db.rows(
        "SELECT u.id,u.name,u.username,u.tenant_id,p.speaker_code,p.gender,p.age_group,p.occupation,"
        " p.province,p.city,p.district,p.dialect,p.qualification_status,p.consent_given,"
        " (SELECT COUNT(*) FROM collection_tasks t WHERE t.user_id=u.id) task_count"
        " FROM users u LEFT JOIN collection_profiles p ON p.user_id=u.id"
        " WHERE u.status='active' AND u.platform_role='annotator'" + tenant_sql + " ORDER BY u.id",
        tuple(tenant_args),
    )
    items = []
    for row in rows:
        items.append({
            "id": row["id"], "name": row["name"], "username": row["username"],
            "speakerCode": row["speaker_code"] or f"SPK{row['id']:06d}",
            "gender": row["gender"] or "", "ageGroup": row["age_group"] or "",
            "occupation": row["occupation"] or "", "province": row["province"] or "",
            "city": row["city"] or "", "district": row["district"] or "", "dialect": row["dialect"] or "",
            "qualificationStatus": row["qualification_status"] or "pending",
            "qualificationLabel": QUALIFICATION_LABELS.get(row["qualification_status"] or "pending"),
            "consentGiven": bool(row["consent_given"]), "taskCount": row["task_count"],
        })
    return {"items": items, "total": len(items)}


@router.post("/admin/speakers/{speaker_id}/review")
def review_speaker(speaker_id: int, body: dict, user: dict = Depends(current_collector)):
    _assert_manager(user)
    target = db.row("SELECT id,tenant_id FROM users WHERE id=? AND platform_role='annotator' AND status='active'", (speaker_id,))
    if not target:
        raise HTTPException(404, "发音人不存在")
    if user["platform_role"] != "platform_admin" and target["tenant_id"] != user.get("tenant_id"):
        raise HTTPException(403, "无权审核该发音人")
    result = str(body.get("result") or "")
    if result not in ("approved", "rejected", "pending"):
        raise HTTPException(400, "发音人审核状态不正确")
    _profile(speaker_id)
    db.execute("UPDATE collection_profiles SET qualification_status=?,updated_at=? WHERE user_id=?",
               (result, db.now(), speaker_id))
    db.log(user["id"], "collection_speaker_review", str(speaker_id), result)
    return {"profile": _profile_out(_profile(speaker_id))}


@router.get("/admin/tasks")
def admin_tasks(status: str = "all", keyword: str = "", user: dict = Depends(current_collector)):
    _assert_reviewer(user)
    clauses = ["1=1"]
    args: list[Any] = []
    if status != "all":
        if status not in TASK_STATUSES:
            raise HTTPException(400, "不支持的任务状态")
        clauses.append("t.status=?")
        args.append(status)
    if keyword.strip():
        clauses.append("(t.task_no LIKE ? OR t.prompt_text LIKE ? OR u.name LIKE ?)")
        value = f"%{keyword.strip()[:80]}%"
        args.extend([value, value, value])
    tenant_sql, tenant_args = _tenant_clause(user, "t")
    rows = db.rows(
        "SELECT t.*,u.name speaker_name,u.username speaker_username,"
        " (SELECT COUNT(*) FROM collection_recordings r WHERE r.task_id=t.id) recording_count"
        " FROM collection_tasks t LEFT JOIN users u ON u.id=t.user_id WHERE " + " AND ".join(clauses) +
        tenant_sql + " ORDER BY t.id DESC LIMIT 300",
        tuple(args + tenant_args),
    )
    return {"items": [_admin_task_out(row) for row in rows], "total": len(rows)}


@router.post("/admin/tasks")
def publish_tasks(body: dict, user: dict = Depends(current_collector)):
    _assert_manager(user)
    assignment_mode = str(body.get("assignmentMode") or "targeted")
    if assignment_mode not in ("targeted", "public"):
        raise HTTPException(400, "采集方式必须为定向采集或公开采集")
    speaker_id = 0
    task_tenant = user.get("tenant_id")
    if assignment_mode == "targeted":
        try:
            speaker_id = int(body.get("userId") or body.get("speakerId") or 0)
        except (TypeError, ValueError) as exc:
            raise HTTPException(400, "定向采集请选择发音人") from exc
        speaker = db.row("SELECT id,tenant_id,status FROM users WHERE id=? AND platform_role='annotator'", (speaker_id,))
        if not speaker or speaker["status"] != "active":
            raise HTTPException(404, "发音人不存在或已停用")
        if user["platform_role"] != "platform_admin" and speaker["tenant_id"] != user.get("tenant_id"):
            raise HTTPException(403, "不能向其他租户的发音人发布任务")
        task_tenant = speaker["tenant_id"]
    raw_items = body.get("tasks") if isinstance(body.get("tasks"), list) else [body]
    if not raw_items or len(raw_items) > 200:
        raise HTTPException(400, "单次请发布 1～200 条语料")
    created_ids = []
    now = db.now()
    with db.connect() as conn:
        for raw in raw_items:
            if not isinstance(raw, dict):
                raise HTTPException(400, "语料格式不正确")
            prompt = str(raw.get("promptText") or body.get("promptText") or "").strip()
            if not prompt:
                raise HTTPException(400, "语料文本不能为空")
            if len(prompt) > 1000:
                raise HTTPException(400, "单条语料不能超过 1000 字")
            standard = str(raw.get("standardizedText") or body.get("standardizedText") or prompt).strip()
            task_no = str(raw.get("taskNo") or "").strip() or f"YJSH-{uuid.uuid4().hex[:10].upper()}"
            recommended = raw.get("recommendedSeconds") or body.get("recommendedSeconds") or 15
            try:
                recommended = min(60, max(2, float(recommended)))
            except (TypeError, ValueError) as exc:
                raise HTTPException(400, "建议时长必须为数字") from exc
            cur = conn.execute(
                "INSERT INTO collection_tasks(task_no,user_id,tenant_id,dialect,province,city,district,scenario,"
                "prompt_text,standardized_text,status,recommended_seconds,created_at,updated_at,assignment_mode)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?)",
                (task_no, speaker_id, task_tenant, str(raw.get("dialect") or body.get("dialect") or "").strip(),
                 str(raw.get("province") or body.get("province") or "").strip(),
                 str(raw.get("city") or body.get("city") or "").strip(),
                 str(raw.get("district") or body.get("district") or "").strip(),
                 str(raw.get("scenario") or body.get("scenario") or "日常生活").strip(), prompt, standard,
                 recommended, now, now, assignment_mode),
            )
            created_ids.append(cur.lastrowid)
        conn.commit()
    db.log(user["id"], "collection_publish", assignment_mode, f"发布 {len(created_ids)} 条采集任务")
    marks = ",".join("?" * len(created_ids))
    rows = db.rows(
        "SELECT t.*,u.name speaker_name,u.username speaker_username,0 recording_count"
        f" FROM collection_tasks t LEFT JOIN users u ON u.id=t.user_id WHERE t.id IN ({marks})",
        tuple(created_ids),
    )
    return {"items": [_admin_task_out(row) for row in rows], "count": len(created_ids)}


def _managed_batch(batch_id: int, user: dict) -> dict:
    batch = db.row("SELECT * FROM collection_batches WHERE id=?", (batch_id,))
    if not batch:
        raise HTTPException(404, "采集批次不存在")
    if user["platform_role"] != "platform_admin" and batch["tenant_id"] != user.get("tenant_id"):
        raise HTTPException(403, "无权查看该采集批次")
    return batch


@router.get("/admin/batches")
def admin_batches(status: str = "all", keyword: str = "", user: dict = Depends(current_collector)):
    _assert_reviewer(user)
    if status not in ("all", "open", "completed"):
        raise HTTPException(400, "不支持的批次状态")
    clauses = ["1=1"]
    args: list[Any] = []
    if status != "all":
        clauses.append("b.status=?")
        args.append(status)
    if keyword.strip():
        clauses.append("(b.batch_no LIKE ? OR b.title LIKE ? OR b.dialect LIKE ?)")
        value = f"%{keyword.strip()[:80]}%"
        args.extend([value, value, value])
    tenant_sql, tenant_args = _tenant_clause(user, "b")
    rows = db.rows(
        "SELECT b.* FROM collection_batches b WHERE " + " AND ".join(clauses) + tenant_sql +
        " ORDER BY b.id DESC LIMIT 200",
        tuple(args + tenant_args),
    )
    return {"items": [_batch_out(batch) for batch in rows], "total": len(rows)}


@router.get("/admin/batches/{batch_id}")
def admin_batch_detail(batch_id: int, user: dict = Depends(current_collector)):
    _assert_reviewer(user)
    batch = _managed_batch(batch_id, user)
    result = _batch_out(batch)
    result["items"] = [{
        "id": item["id"], "position": item["position"], "promptText": item["prompt_text"],
        "standardizedText": item["standardized_text"], "transcript": item["transcript"],
        "referenceSeconds": item["reference_seconds"], "entity": item["entity"], "sourceRow": item["source_row"],
        "approvedCount": item["approved_count"],
        "submittedCount": item["submitted_count"], "rejectedCount": item["rejected_count"],
        "pendingCount": item["pending_count"], "targetCount": batch["copies_required"],
        "completed": item["approved_count"] >= batch["copies_required"],
    } for item in _batch_item_counts(batch_id)]
    assignments = db.rows(
        "SELECT a.*,u.name speaker_name,u.username speaker_username FROM collection_assignments a"
        " JOIN users u ON u.id=a.user_id WHERE a.batch_id=? ORDER BY a.id",
        (batch_id,),
    )
    result["assignments"] = []
    for assignment in assignments:
        item = _assignment_out(assignment)
        item.update({"speakerName": assignment["speaker_name"], "speakerUsername": assignment["speaker_username"]})
        result["assignments"].append(item)
    return {"batch": result}


@router.post("/admin/batches")
def publish_batch(body: dict, user: dict = Depends(current_collector)):
    _assert_manager(user)
    assignment_mode = str(body.get("assignmentMode") or "public")
    if assignment_mode not in ("targeted", "public"):
        raise HTTPException(400, "采集方式必须为定向采集或公开采集")
    try:
        copies_required = int(body.get("copiesRequired") or 1)
    except (TypeError, ValueError) as exc:
        raise HTTPException(400, "每条采集份数必须为整数") from exc
    if not 1 <= copies_required <= 100:
        raise HTTPException(400, "每条采集份数应为 1～100")
    speaker_id = 0
    task_tenant = user.get("tenant_id")
    if assignment_mode == "targeted":
        if copies_required != 1:
            raise HTTPException(400, "定向采集只生成一名发音人的个人任务，每条采集份数应为 1")
        try:
            speaker_id = int(body.get("userId") or body.get("speakerId") or 0)
        except (TypeError, ValueError) as exc:
            raise HTTPException(400, "定向采集请选择发音人") from exc
        speaker = db.row("SELECT id,tenant_id,status FROM users WHERE id=? AND platform_role='annotator'", (speaker_id,))
        if not speaker or speaker["status"] != "active":
            raise HTTPException(404, "发音人不存在或已停用")
        if user["platform_role"] != "platform_admin" and speaker["tenant_id"] != user.get("tenant_id"):
            raise HTTPException(403, "不能向其他租户的发音人发布任务")
        task_tenant = speaker["tenant_id"]
    raw_items = body.get("tasks") if isinstance(body.get("tasks"), list) else [body]
    if not raw_items or len(raw_items) > 500:
        raise HTTPException(400, "单批次请发布 1～500 条语料")
    prepared = []
    prompts = set()
    for raw in raw_items:
        if not isinstance(raw, dict):
            raise HTTPException(400, "语料格式不正确")
        prompt = str(raw.get("promptText") or body.get("promptText") or "").strip()
        if not prompt:
            raise HTTPException(400, "语料文本不能为空")
        if len(prompt) > 1000:
            raise HTTPException(400, "单条语料不能超过 1000 字")
        if prompt in prompts:
            raise HTTPException(400, f"语料文本重复：{prompt[:40]}")
        prompts.add(prompt)
        standard = str(raw.get("standardizedText") or body.get("standardizedText") or prompt).strip()
        prepared.append((prompt, standard))
    try:
        recommended = min(60, max(2, float(body.get("recommendedSeconds") or 15)))
    except (TypeError, ValueError) as exc:
        raise HTTPException(400, "建议时长必须为数字") from exc
    dialect = str(body.get("dialect") or "").strip()
    scenario = str(body.get("scenario") or "日常生活").strip()
    title = str(body.get("title") or "").strip() or f"{dialect or '方言'} · {scenario}采集"
    if len(title) > 100:
        raise HTTPException(400, "批次名称不能超过 100 字")
    batch_no = str(body.get("batchNo") or body.get("taskNo") or "").strip()
    if batch_no and not re.fullmatch(r"[A-Za-z0-9_-]{4,80}", batch_no):
        raise HTTPException(400, "批次编号只能包含字母、数字、横线和下划线")
    batch_no = batch_no or f"YJSH-BATCH-{uuid.uuid4().hex[:10].upper()}"
    now = db.now()
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("SELECT id FROM collection_batches WHERE batch_no=?", (batch_no,)).fetchone():
            raise HTTPException(409, "批次编号已存在")
        release_no = f"YJSH-RELEASE-{uuid.uuid4().hex[:10].upper()}"
        release = conn.execute(
            "INSERT INTO collection_releases(release_no,import_id,source_type,title,tenant_id,assignment_mode,"
            " config_json,created_by,created_at) VALUES(?,NULL,'manual',?,?,?,?,?,?)",
            (release_no, title, task_tenant, assignment_mode,
             json.dumps({"copiesRequired": copies_required, "textCount": len(prepared)}, ensure_ascii=False),
             user["id"], now),
        )
        release_id = release.lastrowid
        cur = conn.execute(
            "INSERT INTO collection_batches(batch_no,title,tenant_id,assignment_mode,dialect,province,city,district,"
            " scenario,recommended_seconds,copies_required,status,created_by,created_at,updated_at,release_id)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,'open',?,?,?,?)",
            (batch_no, title, task_tenant, assignment_mode, dialect, str(body.get("province") or "").strip(),
             str(body.get("city") or "").strip(), str(body.get("district") or "").strip(), scenario,
             recommended, copies_required, user["id"], now, now, release_id),
        )
        batch_id = cur.lastrowid
        for position, (prompt, standard) in enumerate(prepared, 1):
            conn.execute(
                "INSERT INTO collection_batch_items(batch_id,position,prompt_text,standardized_text) VALUES(?,?,?,?)",
                (batch_id, position, prompt, standard),
            )
        batch = conn.execute("SELECT * FROM collection_batches WHERE id=?", (batch_id,)).fetchone()
        assignment_id = _create_assignment(conn, batch, speaker_id)[0] if speaker_id else None
        conn.commit()
    db.log(user["id"], "collection_batch_publish", str(batch_id),
           f"{len(prepared)} 条文本，每条 {copies_required} 份")
    result = {"batch": _batch_out(db.row("SELECT * FROM collection_batches WHERE id=?", (batch_id,))),
              "count": len(prepared)}
    if assignment_id:
        assignment = db.row("SELECT * FROM collection_assignments WHERE id=?", (assignment_id,))
        result["assignment"] = _assignment_out(assignment)
    return result


@router.delete("/admin/tasks/{task_id}")
def withdraw_task(task_id: int, user: dict = Depends(current_collector)):
    _assert_manager(user)
    task = db.row("SELECT * FROM collection_tasks WHERE id=?", (task_id,))
    if not task:
        raise HTTPException(404, "采集任务不存在")
    if user["platform_role"] != "platform_admin" and task["tenant_id"] != user.get("tenant_id"):
        raise HTTPException(403, "无权撤回该任务")
    if task["status"] != "pending" or db.row("SELECT id FROM collection_recordings WHERE task_id=? LIMIT 1", (task_id,)):
        raise HTTPException(409, "仅未产生录音的待录制任务可以撤回")
    db.execute("DELETE FROM collection_tasks WHERE id=?", (task_id,))
    db.log(user["id"], "collection_withdraw", str(task_id), task["task_no"])
    return {"ok": True}
