"""供应商工作台接口（/api/vendor）。

原型 `prototype/vendor-workspace` 的数据层对接入口：
- 复用现有表与权限，不绕过 `flow.transition` 的状态机；
- 新增的分段/交付表只在 `db.init_db` 中幂等建表，老库启动自动升级；
- 对外统一输出 camelCase，字段与原型 `src/mock/types.ts` 对齐；
- 请求体同时兼容 camelCase 与 snake_case，降低前端改造阻力。
"""
from __future__ import annotations

import json
import os
from datetime import date, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request

from . import auth, db, flow

router = APIRouter()

PROJECT_STATUS_LABEL = {"active": "进行中", "archived": "已结束", "paused": "已暂停"}
SEGMENT_STATUSES = ("pending", "draft", "done", "passed", "rejected")
BATCH_STATUS_LABEL = {
    "pending": "待提交", "assigned": "待分配验收员", "submitted": "验收中",
    "approved": "通过", "rejected": "驳回", "appeal": "申诉中", "discarded": "已废弃",
}
NODE_STATUS_LABEL = {
    "pending": "待提交", "assigned": "待分配验收员", "submitted": "验收中",
    "approved": "平台验收通过", "rejected": "平台驳回", "appeal": "申诉中",
}

TASK_SQL = """
SELECT t.*, p.name project_name, p.code project_code, p.modality,
       a.name assignee_name, r.name reviewer_name
FROM tasks t
JOIN projects p ON p.id=t.project_id
LEFT JOIN users a ON a.id=t.assignee_id
LEFT JOIN users r ON r.id=t.reviewer_id
"""


def me(request: Request) -> dict:
    return auth.current_user(request)


# ---------------------------------------------------------------------------
# 通用校验与序列化
# ---------------------------------------------------------------------------

def _project(pid: int) -> dict:
    p = db.row("SELECT * FROM projects WHERE id=?", (pid,))
    if not p:
        raise HTTPException(404, "项目不存在")
    return p


def _assert_project(user: dict, pid: int) -> dict:
    p = _project(pid)
    if not auth.is_admin(user) and pid not in auth.visible_project_ids(user):
        raise HTTPException(403, "无权访问该项目")
    return p


def _get_task(tid: int, user: dict) -> dict:
    t = db.row(TASK_SQL + " WHERE t.id=? AND t.deleted=0", (tid,))
    if not t:
        raise HTTPException(404, "任务不存在")
    auth.assert_task(user, t)
    return t


def _can_annotate(user: dict, task: dict) -> bool:
    return bool(
        auth.is_admin(user)
        or task.get("assignee_id") == user["id"]
        or auth.project_role(user, task["project_id"]) == "manager"
    )


def _can_review(user: dict, task: dict) -> bool:
    return bool(
        user["platform_role"] in ("platform_admin", "reviewer", "project_manager")
        or auth.project_role(user, task["project_id"]) in ("reviewer", "manager")
    )


def _task_status_label(task: dict) -> str:
    if task.get("status") == "annotating" and (task.get("rework_count") or 0) > 0:
        return "已退回"
    return flow.STATUS_LABEL.get(task.get("status"), task.get("status") or "")


def _user_ref(uid) -> dict | None:
    if not uid:
        return None
    u = db.row("SELECT id,name FROM users WHERE id=?", (uid,))
    return {"id": u["id"], "name": u["name"]} if u else None


def _collection_metadata(task: dict) -> dict:
    external_id = task.get("external_id") or ""
    if not external_id:
        return {}
    row = db.row(
        "SELECT r.device_info,p.gender,p.age_group,p.province,p.city,p.district,p.dialect,ct.scenario"
        " FROM collection_tasks ct JOIN collection_recordings r ON r.task_id=ct.id"
        " LEFT JOIN collection_profiles p ON p.user_id=r.user_id WHERE ct.task_no=? ORDER BY r.id DESC LIMIT 1",
        (external_id,),
    )
    if not row:
        return {}
    try:
        device = json.loads(row["device_info"] or "{}")
    except ValueError:
        device = {}
    model = str(device.get("model") or "").strip()
    system = str(device.get("system") or "").strip()
    gender = {"male": "男", "female": "女"}.get(row["gender"] or "", "")
    age = {"young": "青年", "middle": "中年", "senior": "老年"}.get(row["age_group"] or "", "")
    return {
        "recordingDevice": " · ".join(value for value in (model, system) if value),
        "speakerGender": gender, "speakerAge": age,
        "speakerCity": " · ".join(value for value in (row["province"], row["city"], row["district"]) if value),
        "topic": row["scenario"] or row["dialect"] or "",
        "scene": row["scenario"] or "",
    }


def _task_out(task: dict) -> dict:
    media = task.get("media_path") or ""
    result = {
        "id": task["id"],
        "externalId": task.get("external_id") or "",
        "projectId": task["project_id"],
        "projectName": task.get("project_name") or "",
        "name": task["name"],
        "mediaType": task.get("media_type") or "",
        "mediaUrl": "/media/" + os.path.basename(media) if media else "",
        "duration": task.get("duration") or 0,
        "status": task.get("status") or "",
        "statusLabel": _task_status_label(task),
        "assignee": _user_ref(task.get("assignee_id")),
        "reviewer": _user_ref(task.get("reviewer_id")),
        "qcNode": task.get("qc_node") or "",
        "priority": task.get("priority") or "normal",
        "batch": task.get("batch") or "",
        "rework": (task.get("rework_count") or 0) > 0,
        "reworkCount": task.get("rework_count") or 0,
        "progress": task.get("progress") or 0,
        "submittedAt": task.get("updated_at") if task.get("status") in ("submitted", "review") else None,
        "updatedAt": task.get("updated_at"),
        "createdAt": task.get("created_at"),
    }
    result.update(_collection_metadata(task))
    return result


def _segment_out(seg: dict) -> dict:
    return {
        "id": seg["id"],
        "idx": seg["idx"],
        "start": seg["start"],
        "end": seg["end"],
        "speaker": seg["speaker"],
        "text": seg["text"],
        "status": seg["status"],
        "qcNote": seg.get("qc_note") or "",
        "easy": bool(seg.get("easy")),
    }


def _segment_rows(annotation_id: int) -> list[dict]:
    return db.rows(
        "SELECT * FROM annotation_segments WHERE annotation_id=? ORDER BY idx,id",
        (annotation_id,),
    )


def _latest_annotation(tid: int) -> dict | None:
    return db.row(
        "SELECT * FROM annotations WHERE task_id=? ORDER BY updated_at DESC, id DESC LIMIT 1",
        (tid,),
    )


def _normalize_segments(raw) -> list[dict]:
    """把前端提交的分段洗成数据库结构；时间非法时直接 400。"""
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise HTTPException(400, "segments 必须为数组")
    out: list[dict] = []
    for i, seg in enumerate(raw, start=1):
        if not isinstance(seg, dict):
            continue
        try:
            start = max(0.0, round(float(seg.get("start", 0)), 2))
            end = max(start, round(float(seg.get("end", 0)), 2))
        except (TypeError, ValueError):
            raise HTTPException(400, "时间轴数据格式错误")
        status = str(seg.get("status") or "draft")
        if status not in SEGMENT_STATUSES:
            status = "draft"
        out.append({
            "idx": i,
            "start": start,
            "end": end,
            "speaker": str(seg.get("speaker") or seg.get("spk") or ""),
            "text": str(seg.get("text") or ""),
            "status": status,
            "qcNote": str(seg.get("qcNote") or seg.get("qc_note") or ""),
            "easy": 1 if seg.get("easy") else 0,
        })
    return out


_UNSET = object()


def _save_segments(task: dict, user: dict, segs: list[dict], invalid=_UNSET) -> int:
    """同步写 payload.segments 与 annotation_segments，任务保持标注中。
    invalid：传 None 清除无效标记，传 dict 设置；不传保持原样。"""
    tid = task["id"]
    ann = db.row(
        "SELECT * FROM annotations WHERE task_id=? AND status='draft' ORDER BY id DESC LIMIT 1",
        (tid,),
    )
    if ann:
        aid = ann["id"]
        try:
            payload = json.loads(ann["payload"] or "{}")
        except (TypeError, ValueError):
            payload = {}
    else:
        # 退回重做等情况下新开草稿：沿用上一版 payload（拾音目录信息、无效标记等），只替换分段
        prev = _latest_annotation(tid)
        try:
            payload = json.loads(prev["payload"] or "{}") if prev else {}
        except (TypeError, ValueError):
            payload = {}
        if not isinstance(payload, dict):
            payload = {}
        aid = db.execute(
            "INSERT INTO annotations(task_id,user_id,payload,prelabel,status,version,created_at,updated_at)"
            " VALUES(?,?,?,?,?,?,?,?)",
            (tid, user["id"], "{}", "{}", "draft", 1, db.now(), db.now()),
        )
    # payload 继续保留：旧页面、导出与开放 API 仍按 payload 读取
    payload["segments"] = [
        {"start": s["start"], "end": s["end"], "text": s["text"],
         "spk": s["speaker"], "speaker": s["speaker"]}
        for s in segs
    ]
    if invalid is None:
        payload.pop("invalid", None)
    elif invalid is not _UNSET:
        payload["invalid"] = invalid
    db.execute(
        "UPDATE annotations SET payload=?, updated_at=? WHERE id=?",
        (json.dumps(payload, ensure_ascii=False), db.now(), aid),
    )
    ts = db.now()
    with db.connect() as conn:
        conn.execute("DELETE FROM annotation_segments WHERE annotation_id=?", (aid,))
        for s in segs:
            conn.execute(
                "INSERT INTO annotation_segments(task_id,annotation_id,idx,\"start\",\"end\",speaker,text,"
                "status,qc_note,easy,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (tid, aid, s["idx"], s["start"], s["end"], s["speaker"], s["text"],
                 s["status"], s["qcNote"], s["easy"], ts, ts),
            )
        conn.commit()
    return aid


def _apply_segment_qc(task: dict, user: dict, seg_id: int, result: str, reason: str, comment: str) -> dict:
    """单段质检：更新分段状态与意见，并留一条 segment_qc_records。"""
    seg = db.row("SELECT * FROM annotation_segments WHERE id=?", (seg_id,))
    if not seg:
        raise HTTPException(404, "分段不存在")
    if seg["task_id"] != task["id"]:
        raise HTTPException(400, "分段不属于该任务")
    if result not in ("passed", "rejected"):
        raise HTTPException(400, "质检结论必须为 passed 或 rejected")
    if reason and reason not in flow.ALL_ERROR_TYPES:
        reason = "其他"
    if result == "rejected" and not reason:
        reason = "其他"
    note = (comment or reason) if result == "rejected" else ""
    db.execute(
        "UPDATE annotation_segments SET status=?, qc_note=?, updated_at=? WHERE id=?",
        (result, note, db.now(), seg_id),
    )
    db.execute(
        "INSERT INTO segment_qc_records(segment_id,task_id,reviewer_id,result,reason,comment,created_at)"
        " VALUES(?,?,?,?,?,?,?)",
        (seg_id, task["id"], user["id"], result, reason, (comment or "").strip(), db.now()),
    )
    return db.row("SELECT * FROM annotation_segments WHERE id=?", (seg_id,))


def _project_counts(pid: int) -> dict:
    r = db.row(
        "SELECT COUNT(*) total,"
        " SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) pending,"
        " SUM(CASE WHEN status='annotating' THEN 1 ELSE 0 END) doing,"
        " SUM(CASE WHEN status IN ('submitted','review') THEN 1 ELSE 0 END) submitted,"
        " SUM(CASE WHEN status='review_done' THEN 1 ELSE 0 END) review_done,"
        " SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) done"
        " FROM tasks WHERE project_id=? AND deleted=0",
        (pid,),
    ) or {}
    return {
        "total": r.get("total") or 0,
        "pending": r.get("pending") or 0,
        "doing": r.get("doing") or 0,
        "submitted": r.get("submitted") or 0,
        "reviewDone": r.get("review_done") or 0,
        "done": r.get("done") or 0,
        "draft": 0,
    }


def _project_out(p: dict) -> dict:
    owner = db.row("SELECT name FROM users WHERE id=?", (p.get("owner_id"),)) if p.get("owner_id") else None
    return {
        "id": p["id"],
        "code": p["code"],
        "name": p["name"],
        "type": p.get("modality") or "",
        "lang": p.get("lang") or "普通话",
        "status": PROJECT_STATUS_LABEL.get(p.get("status"), p.get("status") or ""),
        "statusKey": p.get("status") or "active",
        "targetHours": p.get("target_hours") or 0,
        "allocatedHours": _allocated_hours(p["id"]),
        "planHours": p.get("plan_hours") or 0,
        "planAssigned": p.get("plan_assigned") or 0,
        "createdAt": p.get("created_at"),
        "owner": owner["name"] if owner else "",
        "subOrgs": _sub_org_rows(p["id"], p["name"]),
        "counts": _project_counts(p["id"]),
    }


# ---------------------------------------------------------------------------
# 工作台概览
# ---------------------------------------------------------------------------

@router.get("/api/vendor/overview")
def vendor_overview(user: dict = Depends(me)):
    ids = auth.visible_project_ids(user)
    marks = ",".join("?" * len(ids)) if ids else ""
    org = db.row("SELECT id,code,name,org_type FROM orgs WHERE id=?", (user.get("org_id"),)) if user.get("org_id") else None
    tenant = db.row("SELECT id,code,name FROM tenants WHERE id=?", (user.get("tenant_id"),)) if user.get("tenant_id") else None
    counts = {
        "projects": len(ids),
        "myTasks": 0,
        "toReview": 0,
        "toAccept": 0,
    }
    if ids:
        counts["myTasks"] = db.row(
            f"SELECT COUNT(*) c FROM tasks WHERE deleted=0 AND assignee_id=? AND status IN ('pending','annotating')"
            f" AND project_id IN ({marks})",
            (user["id"], *ids),
        )["c"]
        counts["toReview"] = db.row(
            f"SELECT COUNT(*) c FROM tasks WHERE deleted=0 AND status IN ('submitted','review')"
            f" AND (reviewer_id=? OR COALESCE(reviewer_id,0)=0) AND project_id IN ({marks})",
            (user["id"], *ids),
        )["c"]
        counts["toAccept"] = db.row(
            f"SELECT COUNT(*) c FROM tasks WHERE deleted=0 AND status='review_done' AND project_id IN ({marks})",
            tuple(ids),
        )["c"]
    return {
        "user": {
            "id": user["id"],
            "username": user["username"],
            "name": user["name"],
            "role": user["platform_role"],
            "roleLabel": auth.PLATFORM_ROLES.get(user["platform_role"], user["platform_role"]),
        },
        "tenant": {"id": tenant["id"], "code": tenant["code"], "name": tenant["name"]} if tenant else None,
        "org": {
            "id": org["id"],
            "code": org["code"],
            "name": org["name"],
            "type": org.get("org_type") or "vendor",
        } if org else None,
        "counts": counts,
    }


# ---------------------------------------------------------------------------
# 项目与成员
# ---------------------------------------------------------------------------

@router.get("/api/vendor/projects")
def vendor_projects(status: str = "", user: dict = Depends(me)):
    ids = auth.visible_project_ids(user)
    if not ids:
        return {"projects": []}
    marks = ",".join("?" * len(ids))
    conds = [f"id IN ({marks})"]
    vals: list = list(ids)
    if status in ("active", "archived", "paused"):
        conds.append("COALESCE(status,'active')=?")
        vals.append(status)
    items = db.rows(
        "SELECT * FROM projects WHERE " + " AND ".join(conds) + " ORDER BY id DESC",
        tuple(vals),
    )
    return {"projects": [_project_out(p) for p in items]}


@router.get("/api/vendor/projects/{pid}")
def vendor_project_detail(pid: int, user: dict = Depends(me)):
    p = _assert_project(user, pid)
    data = _project_out(p)
    data["description"] = p.get("description") or ""
    data["memberCount"] = db.row(
        "SELECT COUNT(*) c FROM project_members WHERE project_id=?", (pid,)
    )["c"]
    data["labels"] = json.loads(p.get("label_config") or "{}")
    data["myRole"] = auth.project_role(user, pid)
    return {"project": data}


@router.get("/api/vendor/projects/{pid}/members")
def vendor_members(pid: int, user: dict = Depends(me)):
    _assert_project(user, pid)
    items = db.rows(
        "SELECT u.id,u.name,u.username,u.platform_role,u.status,u.created_at,u.phone,u.org_id,u.team_id,"
        " m.project_role FROM project_members m JOIN users u ON u.id=m.user_id"
        " WHERE m.project_id=? ORDER BY u.id",
        (pid,),
    )
    out = []
    for it in items:
        dept = db.row("SELECT name FROM teams WHERE id=?", (it["team_id"],)) if it.get("team_id") else None
        sub_org = db.row("SELECT name FROM orgs WHERE id=?", (it["org_id"],)) if it.get("org_id") else None
        tasks = db.row(
            "SELECT COUNT(*) c FROM tasks WHERE deleted=0 AND project_id=? AND assignee_id=?",
            (pid, it["id"]),
        )["c"]
        out.append({
            "id": it["id"],
            "name": it["name"],
            "account": it["username"],
            "phone": it.get("phone") or "",
            "role": it["platform_role"],
            "roleLabel": auth.PLATFORM_ROLES.get(it["platform_role"], it["platform_role"]),
            "orgRole": it["project_role"],
            "orgRoleLabel": auth.PROJECT_ROLES.get(it["project_role"], it["project_role"]),
            "dept": dept["name"] if dept else "",
            "subOrg": sub_org["name"] if sub_org else "",
            "status": "活跃" if it["status"] == "active" else "停用",
            "joinedAt": it["created_at"],
            "tasks": tasks,
            "recording": _recording_summary(it["id"]),
        })
    return {"members": out}


# ---------------------------------------------------------------------------
# 任务
# ---------------------------------------------------------------------------

@router.get("/api/vendor/projects/{pid}/tasks")
def vendor_tasks(pid: int, status: str = "", scope: str = "", user: dict = Depends(me)):
    _assert_project(user, pid)
    conds = ["t.project_id=?", "t.deleted=0"]
    vals: list = [pid]
    if scope == "pool":
        conds.append("t.status='pending'")
        conds.append("(t.assignee_id IS NULL OR t.assignee_id=0)")
    elif scope == "mine":
        conds.append("t.assignee_id=?")
        vals.append(user["id"])
    if status:
        conds.append("t.status=?")
        vals.append(status)
    items = db.rows(
        # 任务池按导入顺序从前往后领；我的任务新的在前
        TASK_SQL + " WHERE " + " AND ".join(conds)
        + (" ORDER BY t.id ASC LIMIT 500" if scope == "pool" else " ORDER BY t.id DESC LIMIT 500"),
        tuple(vals),
    )
    return {"tasks": [_task_out(t) for t in items]}


@router.post("/api/vendor/tasks/{tid}/claim")
def vendor_claim(tid: int, user: dict = Depends(me)):
    t = db.row("SELECT * FROM tasks WHERE id=? AND deleted=0", (tid,))
    if not t:
        raise HTTPException(404, "任务不存在")
    _assert_project(user, t["project_id"])
    if t["status"] != "pending":
        raise HTTPException(409, "任务不在待领取状态")
    if t.get("assignee_id") not in (None, 0, user["id"]):
        raise HTTPException(409, "任务已被他人领取")
    if not auth.is_admin(user) and auth.project_role(user, t["project_id"]) not in ("annotator", "manager"):
        raise HTTPException(403, "当前角色不能领取该项目任务")
    if t.get("assignee_id") != user["id"]:
        # 原子流转：只有仍处于 pending 才能改为标注中，避免并发重复领取
        flow.transition(tid, "annotating", frm=("pending",), sets={"assignee_id": user["id"]})
    elif t["status"] == "pending":
        flow.transition(tid, "annotating", frm=("pending",))
    db.log(user["id"], "claim", f"task:{tid}", "供应商工作台领取")
    return {"ok": True, "task": _task_out(_get_task(tid, user))}


# ---------------------------------------------------------------------------
# 标注
# ---------------------------------------------------------------------------

def _table_exists(name: str) -> bool:
    return bool(db.row("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)))


def _reference_texts(tid: int) -> dict:
    """录音对应的参考文本：方言原文（要读的句子）和标准普通话，标注、质检时对照用。

    来源（payload 键名）：
    - 小程序采集发布：promptText（方言）/ standardizedText（普通话）；
    - 拾音审核通过直接推送、拾音语音包导入：rawTranscript（方言原文）/ standardizedText（普通话）。
    老标注页提交可能整体覆盖 payload，所以从新到旧找所有标注；
    早于本字段发布的任务按 sourceRecordingId 回源表补齐。
    """
    dialect, standard, source, source_id = "", "", "", ""
    for a in db.rows("SELECT payload FROM annotations WHERE task_id=? ORDER BY id DESC", (tid,)):
        try:
            p = json.loads(a["payload"] or "{}")
        except (TypeError, ValueError):
            continue
        if not isinstance(p, dict):
            continue
        dialect = dialect or str(p.get("rawTranscript") or p.get("promptText") or p.get("dialectText") or "")
        standard = standard or str(p.get("standardizedText") or "")
        source = source or str(p.get("source") or "")
        source_id = source_id or str(p.get("sourceRecordingId") or "")
        if dialect and standard:
            break
    if (not dialect or not standard) and source_id:
        r = None
        if source == "miniapp_collection" and _table_exists("collection_batch_items"):
            r = db.row(
                "SELECT bi.prompt_text dialect, bi.standardized_text standard FROM collection_recordings rec"
                " JOIN collection_tasks t ON t.id=rec.task_id JOIN collection_batch_items bi ON bi.id=t.batch_item_id"
                " WHERE rec.id=?", (source_id,))
        elif source == "shiyin" and _table_exists("sy_sentences"):
            r = db.row(
                "SELECT s.text_dialect dialect, s.text_mandarin standard FROM sy_recordings c"
                " JOIN sy_sentences s ON s.id=c.sentence_id WHERE c.id=?", (source_id,))
        if r:
            dialect = dialect or (r["dialect"] or "")
            standard = standard or (r["standard"] or "")
    return {"dialectText": dialect, "standardText": standard}


@router.get("/api/vendor/tasks/{tid}/annotation")
def vendor_annotation(tid: int, user: dict = Depends(me)):
    task = _get_task(tid, user)
    ann = _latest_annotation(tid)
    segments: list[dict] = []
    annotation = None
    if ann:
        segments = _segment_rows(ann["id"])
        if not segments:
            # 旧标注只写了 payload.segments：即时回填后重新读取
            db.backfill_annotation_segments()
            segments = _segment_rows(ann["id"])
        annotation = {
            "id": ann["id"],
            "status": ann["status"],
            "version": ann["version"],
            "userId": ann["user_id"],
            "updatedAt": ann["updated_at"],
        }
    return {
        "task": _task_out(task),
        "annotation": annotation,
        "segments": [_segment_out(s) for s in segments],
        "reference": _reference_texts(tid),
        "checks": _qc_checks(task, segments),
        "qcNote": _last_qc_note(tid) if task["status"] in flow.EDITABLE else None,
    }


def _qc_checks(task: dict, segs: list[dict]) -> dict | None:
    from . import shiyin_qiancheng  # 千城模块反向依赖本模块，延迟导入
    return shiyin_qiancheng.task_checks(task, segs)


def _last_qc_note(tid: int) -> dict | None:
    """被退回的任务：最近一次质检打回的原因、意见、质检员。"""
    r = db.row(
        "SELECT r.*, u.name reviewer_name FROM qc_records r LEFT JOIN users u ON u.id=r.reviewer_id"
        " WHERE r.task_id=? ORDER BY r.id DESC LIMIT 1", (tid,))
    if not r or r.get("result") != "rejected":
        return None
    try:
        types = json.loads(r.get("error_types") or "[]")
    except (TypeError, ValueError):
        types = []
    return {"reasons": types, "comment": r.get("comment") or "", "reviewer": r.get("reviewer_name") or "",
            "at": r.get("created_at")}


def _parse_invalid(body: dict, user: dict):
    """body.invalid：{reason, note} 设为无效；null 清除；缺省不改。"""
    if "invalid" not in body:
        return _UNSET
    v = body.get("invalid")
    if not v:
        return None
    if not isinstance(v, dict) or not str(v.get("reason") or "").strip():
        raise HTTPException(400, "标记无效需要选择原因")
    return {"reason": str(v["reason"]).strip()[:40], "note": str(v.get("note") or "").strip()[:200],
            "by": user.get("name") or user.get("username") or "", "at": db.now()}


@router.put("/api/vendor/tasks/{tid}/annotation")
def vendor_save_annotation(tid: int, body: dict, user: dict = Depends(me)):
    task = _get_task(tid, user)
    if not _can_annotate(user, task):
        raise HTTPException(403, "仅任务标注员可保存标注")
    if task["status"] not in flow.EDITABLE:
        raise HTTPException(400, f"任务「{_task_status_label(task)}」，当前不可修改标注")
    segs = _normalize_segments(body.get("segments"))
    aid = _save_segments(task, user, segs, _parse_invalid(body, user))
    if task["status"] == "pending":
        flow.transition(tid, "annotating", frm=("pending",))
    db.log(user["id"], "save_annotation", f"task:{tid}", f"{len(segs)} 段")
    rows = _segment_rows(aid)
    return {
        "ok": True,
        "annotationId": aid,
        "savedAt": db.now(),
        "segments": [_segment_out(s) for s in rows],
        "checks": _qc_checks(task, rows),
    }


@router.post("/api/vendor/tasks/{tid}/annotation/submit")
def vendor_submit_annotation(tid: int, body: dict, user: dict = Depends(me)):
    task = _get_task(tid, user)
    if not _can_annotate(user, task):
        raise HTTPException(403, "仅任务标注员可提交质检")
    if task["status"] not in flow.EDITABLE:
        raise HTTPException(400, f"任务「{_task_status_label(task)}」，当前不可重复提交")
    invalid = _parse_invalid(body, user)
    if isinstance(body.get("segments"), list) or invalid is not _UNSET:
        if isinstance(body.get("segments"), list):
            segs_in = _normalize_segments(body.get("segments"))
        else:  # 只改无效标记：沿用现有分段
            prev = _latest_annotation(tid)
            segs_in = _normalize_segments([_segment_out(s) for s in _segment_rows(prev["id"])] if prev else [])
        _save_segments(task, user, segs_in, invalid)
    ann = _latest_annotation(tid)
    segs = _segment_rows(ann["id"]) if ann else []
    checks = _qc_checks(task, segs)
    marked_invalid = bool(checks and checks.get("invalid"))
    if not marked_invalid:
        if not ann or not segs:
            raise HTTPException(400, "至少需要一段标注结果才能提交")
        if not any((s.get("text") or "").strip() for s in segs):
            raise HTTPException(400, "至少需要填写一段转写文本才能提交")
        if checks and checks["errors"]:
            raise HTTPException(400, "千城检查未通过：" + "；".join(checks["errors"]) + "。改好后再提交，或标记无效")
    elif not ann:
        raise HTTPException(400, "任务尚无标注结果")
    flow.transition(
        tid, "submitted",
        sets={"qc_required": 1, "qc_round": (task.get("qc_round") or 0) + 1, "progress": 90},
    )
    flow.ensure_reviewer(task)
    db.execute(
        "UPDATE annotations SET status='submitted', version=version+1, updated_at=? WHERE id=?",
        (db.now(), ann["id"]),
    )
    # 退回后重新提交：被拒的段也回到待质检，质检员重新看
    db.execute(
        "UPDATE annotation_segments SET status='done', updated_at=? WHERE annotation_id=?"
        " AND status IN ('pending','draft','rejected')",
        (db.now(), ann["id"]),
    )
    db.log(user["id"], "submit", f"task:{tid}", f"annotation:{ann['id']} · {len(segs)} 段")
    return {"ok": True, "status": "submitted", "statusLabel": "待质检", "message": "已提交质检"}


# ---------------------------------------------------------------------------
# 质检
# ---------------------------------------------------------------------------

@router.get("/api/vendor/projects/{pid}/qc-queue")
def vendor_qc_queue(pid: int, user: dict = Depends(me)):
    _assert_project(user, pid)
    items = db.rows(
        TASK_SQL + " WHERE t.project_id=? AND t.deleted=0 AND t.status IN ('submitted','review')"
        " ORDER BY t.updated_at DESC LIMIT 200",
        (pid,),
    )
    out = []
    for t in items:
        ann = _latest_annotation(t["id"])
        row = _task_out(t)
        row["annotationId"] = ann["id"] if ann else None
        row["annotationStatus"] = ann["status"] if ann else ""
        stats = db.row(
            "SELECT COUNT(*) total,"
            " SUM(CASE WHEN status='passed' THEN 1 ELSE 0 END) passed,"
            " SUM(CASE WHEN status='rejected' THEN 1 ELSE 0 END) rejected"
            " FROM annotation_segments WHERE task_id=?",
            (t["id"],),
        ) or {}
        row["segmentTotal"] = stats.get("total") or 0
        row["segmentPassed"] = stats.get("passed") or 0
        row["segmentRejected"] = stats.get("rejected") or 0
        out.append(row)
    return {"tasks": out}


@router.post("/api/vendor/segments/{sid}/qc")
def vendor_segment_qc(sid: int, body: dict, user: dict = Depends(me)):
    seg = db.row("SELECT * FROM annotation_segments WHERE id=?", (sid,))
    if not seg:
        raise HTTPException(404, "分段不存在")
    task = _get_task(seg["task_id"], user)
    if not _can_review(user, task):
        raise HTTPException(403, "仅质检员可执行质检")
    if task["status"] not in ("submitted", "review"):
        raise HTTPException(400, "当前任务状态不可质检")
    saved = _apply_segment_qc(
        task, user, sid,
        body.get("result") or "",
        (body.get("reason") or "").strip(),
        (body.get("comment") or "").strip(),
    )
    return {"ok": True, "segment": _segment_out(saved)}


@router.post("/api/vendor/tasks/{tid}/qc/submit")
def vendor_qc_submit(tid: int, body: dict, user: dict = Depends(me)):
    task = _get_task(tid, user)
    if not _can_review(user, task):
        raise HTTPException(403, "仅质检员可提交质检")
    if task["status"] not in ("submitted", "review"):
        raise HTTPException(400, "当前任务状态不可质检")
    ann = _latest_annotation(tid)
    if not ann:
        raise HTTPException(400, "任务尚无标注结果")
    # 先落前端逐段结论，再按整篇结论做状态流转
    for item in body.get("segments") or []:
        if isinstance(item, dict) and item.get("id"):
            _apply_segment_qc(
                task, user, int(item["id"]),
                item.get("result") or "",
                (item.get("reason") or "").strip(),
                (item.get("comment") or "").strip(),
            )
    segs = _segment_rows(ann["id"])
    forced = body.get("result") or ""
    if forced and forced not in ("approved", "rejected"):
        raise HTTPException(400, "质检结论必须为 approved 或 rejected")
    if not segs and not forced:
        raise HTTPException(400, "暂无可质检的分段，请先完成标注")
    rejected = [s for s in segs if s["status"] == "rejected"]
    total = len(segs)
    passed = total - len(rejected)
    score = float(body.get("score") or (round(passed / total * 100, 1) if total else 0))
    comment = (body.get("comment") or "").strip()
    if forced == "rejected" or rejected:
        rec = None
        if rejected:
            rec = db.row(
                "SELECT reason FROM segment_qc_records WHERE segment_id=? ORDER BY id DESC LIMIT 1",
                (rejected[0]["id"],),
            )
        reason = (body.get("reason") or (rec["reason"] if rec else "") or "其他").strip()
        if reason not in flow.ALL_ERROR_TYPES:
            reason = "其他"
        flow.apply_review(
            task, ann, user["id"], "rejected", score=score,
            comment=comment or f"{reason}：{len(rejected) or total} 段不合格",
            error_types=[reason],
        )
        db.execute(
            "INSERT INTO rework_events(task_id,package_id,scope,reason,actor_id,created_at)"
            " VALUES(?,?,?,?,?,?)",
            (tid, task.get("package_id"), body.get("scope") or "item", reason, user["id"], db.now()),
        )
        db.log(user["id"], "review", f"task:{tid}", f"rejected · {reason}")
        return {
            "ok": True, "result": "rejected", "status": "annotating", "statusLabel": "已退回",
            "rejectedSegments": len(rejected) or total, "score": score,
        }
    flow.apply_review(task, ann, user["id"], "approved", score=score, comment=comment)
    db.log(user["id"], "review", f"task:{tid}", f"approved {score}")
    return {
        "ok": True, "result": "approved", "status": "review_done", "statusLabel": "待验收",
        "passedSegments": passed, "score": score,
    }


# ---------------------------------------------------------------------------
# 交付
# ---------------------------------------------------------------------------

@router.get("/api/vendor/projects/{pid}/deliveries")
def vendor_deliveries(pid: int, user: dict = Depends(me)):
    _assert_project(user, pid)
    batches = db.rows(
        "SELECT b.*,u.name acceptor_name FROM delivery_batches b"
        " LEFT JOIN users u ON u.id=b.acceptor_id WHERE b.project_id=? ORDER BY b.id DESC",
        (pid,),
    )
    nodes = db.rows(
        "SELECT n.*,b.code batch_code FROM delivery_nodes n"
        " LEFT JOIN delivery_batches b ON b.id=n.batch_id WHERE n.project_id=? ORDER BY n.id DESC",
        (pid,),
    )
    return {
        "batches": [{
            "id": b["id"],
            "batchId": b["id"],
            "projectId": b["project_id"],
            "code": b["code"],
            "name": b["name"],
            "tasks": b["task_count"],
            "hours": b["hours"],
            "status": BATCH_STATUS_LABEL.get(b["status"], b["status"]),
            "statusKey": b["status"],
            "acceptor": b.get("acceptor_name") or "",
            "createdAt": b["created_at"],
            "updatedAt": b["updated_at"],
        } for b in batches],
        "nodes": [_node_out(n, n.get("batch_code") or "") for n in nodes],
    }


@router.post("/api/vendor/delivery-batches/{bid}/submit")
def vendor_submit_batch(bid: int, body: dict, user: dict = Depends(me)):
    b = db.row("SELECT * FROM delivery_batches WHERE id=?", (bid,))
    if not b:
        raise HTTPException(404, "交付批次不存在")
    _assert_project(user, b["project_id"])
    if not auth.is_admin(user) and auth.project_role(user, b["project_id"]) != "manager":
        raise HTTPException(403, "仅项目管理者可提交交付")
    if b["status"] not in ("pending", "rejected"):
        raise HTTPException(400, "当前批次状态不可提交验收")
    db.execute("UPDATE delivery_batches SET status='submitted', updated_at=? WHERE id=?", (db.now(), bid))
    db.execute(
        "UPDATE delivery_nodes SET status='submitted' WHERE batch_id=? AND status='pending'",
        (bid,),
    )
    db.log(user["id"], "delivery_submit", f"batch:{bid}", b.get("code") or "")
    return {"ok": True, "status": "submitted", "statusLabel": "待验收"}


# ---------------------------------------------------------------------------
# 统计
# ---------------------------------------------------------------------------

@router.get("/api/vendor/projects/{pid}/stats")
def vendor_stats(pid: int, user: dict = Depends(me)):
    _assert_project(user, pid)
    counts = _project_counts(pid)
    hours = db.row(
        "SELECT COALESCE(SUM(duration),0) seconds FROM tasks WHERE project_id=? AND deleted=0",
        (pid,),
    )["seconds"]
    done_hours = db.row(
        "SELECT COALESCE(SUM(duration),0) seconds FROM tasks WHERE project_id=? AND deleted=0 AND status='done'",
        (pid,),
    )["seconds"]
    rework = db.row(
        "SELECT COUNT(*) c FROM tasks WHERE project_id=? AND deleted=0 AND rework_count>0",
        (pid,),
    )["c"]
    qc = db.rows(
        "SELECT result,COUNT(*) c FROM qc_records WHERE task_id IN"
        " (SELECT id FROM tasks WHERE project_id=? AND deleted=0) GROUP BY result",
        (pid,),
    )
    qc_total = sum(r["c"] for r in qc)
    qc_pass = sum(r["c"] for r in qc if r["result"] in ("approved", "auto_approved", "pass"))
    segment = db.row(
        "SELECT COUNT(*) total, SUM(CASE WHEN status='passed' THEN 1 ELSE 0 END) passed,"
        " SUM(CASE WHEN status='rejected' THEN 1 ELSE 0 END) rejected"
        " FROM annotation_segments WHERE task_id IN (SELECT id FROM tasks WHERE project_id=? AND deleted=0)",
        (pid,),
    ) or {}
    seg_total = segment.get("total") or 0
    return {
        "projectId": pid,
        "counts": counts,
        "hours": round((hours or 0) / 3600, 2),
        "doneHours": round((done_hours or 0) / 3600, 2),
        "reworkTasks": rework,
        "reworkRate": round(rework / counts["total"] * 100, 1) if counts["total"] else 0,
        "qcPassRate": round(qc_pass / qc_total * 100, 1) if qc_total else 0,
        "segmentTotal": seg_total,
        "segmentPassed": segment.get("passed") or 0,
        "segmentRejected": segment.get("rejected") or 0,
        "segmentPassRate": round((segment.get("passed") or 0) / seg_total * 100, 1) if seg_total else 0,
    }


# ---------------------------------------------------------------------------
# P1：组织与成员
# ---------------------------------------------------------------------------

def _is_manager(user: dict, pid: int) -> bool:
    return auth.is_admin(user) or auth.project_role(user, pid) == "manager"


def _assert_manager(user: dict, pid: int, msg: str = "仅项目管理者可执行该操作") -> None:
    _assert_project(user, pid)
    if not _is_manager(user, pid):
        raise HTTPException(403, msg)


@router.get("/api/vendor/orgs")
def vendor_orgs(user: dict = Depends(me)):
    """当前账号可见的组织（供应商工作台选组织页使用）。"""
    if auth.is_admin(user):
        items = db.rows("SELECT * FROM orgs WHERE COALESCE(status,'active')='active' ORDER BY id")
    elif user.get("org_id"):
        items = db.rows("SELECT * FROM orgs WHERE id=? ORDER BY id", (user["org_id"],))
    else:
        items = []
    out = []
    for o in items:
        members = db.row("SELECT COUNT(*) c FROM users WHERE org_id=? AND status='active'", (o["id"],))["c"]
        out.append({
            "id": o["id"],
            "code": o["code"],
            "name": o["name"],
            "type": o.get("org_type") or "vendor",
            "vendor": (o.get("org_type") or "vendor") == "vendor",
            "role": "组织管理员" if auth.is_admin(user) or o.get("manager_id") == user["id"] else "成员",
            "members": members,
        })
    return {"orgs": out}


@router.get("/api/vendor/org/members")
def vendor_org_members(status: str = "", keyword: str = "", scope: str = "internal", user: dict = Depends(me)):
    """内部成员与外部发音人分目录管理。"""
    if scope not in ("internal", "external"):
        raise HTTPException(400, "成员范围不正确")
    conds = ["user_source=?"]
    vals: list = [scope]
    if user.get("org_id") and not auth.is_admin(user):
        if scope == "external":
            conds.append("org_id=(SELECT id FROM orgs WHERE code='external-speakers')")
        else:
            conds.append("org_id=?")
            vals.append(user["org_id"])
    if status in ("active", "disabled"):
        conds.append("status=?")
        vals.append(status)
    if keyword:
        conds.append("(name LIKE ? OR username LIKE ? OR phone LIKE ?)")
        vals.extend([f"%{keyword}%"] * 3)
    items = db.rows(
        "SELECT id,name,username,platform_role,status,phone,org_id,team_id,created_at"
        " FROM users WHERE " + " AND ".join(conds) + " ORDER BY id DESC LIMIT 500",
        tuple(vals),
    )
    out = []
    for u in items:
        dept = db.row("SELECT name FROM teams WHERE id=?", (u["team_id"],)) if u.get("team_id") else None
        org = db.row("SELECT name FROM orgs WHERE id=?", (u["org_id"],)) if u.get("org_id") else None
        out.append({
            "id": u["id"],
            "name": u["name"],
            "account": u["username"],
            "phone": u.get("phone") or "",
            "role": u["platform_role"],
            "roleLabel": auth.PLATFORM_ROLES.get(u["platform_role"], u["platform_role"]),
            "orgRole": "外部发音人" if scope == "external" else "普通成员",
            "source": scope,
            "dept": dept["name"] if dept else "",
            "subOrg": org["name"] if org else "",
            "status": "活跃" if u["status"] == "active" else "停用",
            "joinedAt": u["created_at"],
            "tasks": db.row(
                "SELECT COUNT(*) c FROM tasks WHERE deleted=0 AND assignee_id=?", (u["id"],)
            )["c"],
            "recording": _recording_summary(u["id"]),
        })
    return {"members": out}


@router.post("/api/vendor/org/members")
def vendor_create_member(body: dict, user: dict = Depends(me)):
    """新增组织成员；账号已存在时只补充资料，不覆盖密码。"""
    name = (body.get("name") or "").strip()
    account = (body.get("username") or body.get("account") or "").strip()
    if not name or not account:
        raise HTTPException(400, "姓名与账号不能为空")
    role = body.get("role") or "annotator"
    if role not in auth.PLATFORM_ROLES:
        role = "annotator"
    exists = db.row("SELECT * FROM users WHERE username=?", (account,))
    if exists:
        uid = exists["id"]
        db.execute(
            "UPDATE users SET name=?, platform_role=?, phone=? WHERE id=?",
            (name, role, (body.get("phone") or "").strip(), uid),
        )
    else:
        uid = db.execute(
            "INSERT INTO users(username,name,password_hash,platform_role,status,phone,tenant_id,org_id,created_at)"
            " VALUES(?,?,?,?,?,?,?,?,?)",
            (account, name, db.hash_password(db.DEFAULT_PASSWORD), role, "active",
             (body.get("phone") or "").strip(), user.get("tenant_id"), user.get("org_id"), db.now()),
        )
    if body.get("teamId") is not None or body.get("team_id") is not None:
        _assign_member_team(uid, body.get("teamId", body.get("team_id")))
    db.log(user["id"], "member_create", f"user:{uid}", account)
    return {"ok": True, "id": uid, "defaultPassword": db.DEFAULT_PASSWORD if not exists else None}


@router.patch("/api/vendor/org/members/{uid}")
def vendor_update_member(uid: int, body: dict, user: dict = Depends(me)):
    target = db.row("SELECT * FROM users WHERE id=?", (uid,))
    if not target:
        raise HTTPException(404, "成员不存在")
    sets, vals = [], []
    if body.get("name"):
        sets.append("name=?")
        vals.append(str(body["name"]).strip())
    if body.get("phone") is not None:
        sets.append("phone=?")
        vals.append(str(body["phone"]).strip())
    role = body.get("role") or body.get("platformRole")
    if role:
        if role not in auth.PLATFORM_ROLES:
            raise HTTPException(400, "未知角色")
        sets.append("platform_role=?")
        vals.append(role)
    status = body.get("status")
    if status in ("active", "disabled"):
        sets.append("status=?")
        vals.append(status)
    move_team = "teamId" in body or "team_id" in body
    if not sets and not move_team:
        raise HTTPException(400, "没有需要更新的字段")
    if sets:
        vals.append(uid)
        db.execute("UPDATE users SET " + ",".join(sets) + " WHERE id=?", tuple(vals))
    if move_team:
        _assign_member_team(uid, body.get("teamId", body.get("team_id")))
    db.log(user["id"], "member_update", f"user:{uid}", ",".join(sets) or "team")
    return {"ok": True}


@router.delete("/api/vendor/org/members/{uid}")
def vendor_delete_member(uid: int, user: dict = Depends(me)):
    target = db.row("SELECT * FROM users WHERE id=?", (uid,))
    if not target:
        raise HTTPException(404, "成员不存在")
    if uid == user["id"]:
        raise HTTPException(400, "不能移除自己")
    # 不物理删除：保留历史标注与审计，改为停用并移出项目成员
    db.execute("UPDATE users SET status='disabled' WHERE id=?", (uid,))
    db.execute("DELETE FROM project_members WHERE user_id=?", (uid,))
    db.log(user["id"], "member_remove", f"user:{uid}", target["username"])
    return {"ok": True}


# ---------------------------------------------------------------------------
# P1：项目成员增删改
# ---------------------------------------------------------------------------

@router.post("/api/vendor/projects/{pid}/members")
def vendor_add_project_member(pid: int, body: dict, user: dict = Depends(me)):
    _assert_manager(user, pid)
    role = body.get("role") or body.get("orgRole") or "annotator"
    if role not in auth.PROJECT_ROLES:
        raise HTTPException(400, "未知项目角色")
    target = None
    if body.get("userId"):
        target = db.row("SELECT * FROM users WHERE id=?", (int(body["userId"]),))
    elif body.get("username") or body.get("account"):
        target = db.row("SELECT * FROM users WHERE username=?", (body.get("username") or body.get("account"),))
    if not target:
        raise HTTPException(404, "成员不存在，请先在组织成员中创建")
    if target["status"] != "active":
        raise HTTPException(400, "该成员已停用")
    db.execute(
        "INSERT OR REPLACE INTO project_members(project_id,user_id,project_role) VALUES(?,?,?)",
        (pid, target["id"], role),
    )
    db.notify(target["id"], "加入项目", f"你已被加入项目 #{pid}", "project", f"#/vendor/project/{pid}")
    db.log(user["id"], "project_member_add", f"project:{pid}", f"{target['username']} · {role}")
    return {"ok": True, "userId": target["id"]}


@router.patch("/api/vendor/projects/{pid}/members/{uid}")
def vendor_update_project_member(pid: int, uid: int, body: dict, user: dict = Depends(me)):
    _assert_manager(user, pid)
    role = body.get("role") or body.get("orgRole")
    if role not in auth.PROJECT_ROLES:
        raise HTTPException(400, "未知项目角色")
    if not db.row("SELECT 1 FROM project_members WHERE project_id=? AND user_id=?", (pid, uid)):
        raise HTTPException(404, "该成员不在项目中")
    db.execute("UPDATE project_members SET project_role=? WHERE project_id=? AND user_id=?", (role, pid, uid))
    db.log(user["id"], "project_member_update", f"project:{pid}", f"user:{uid} · {role}")
    return {"ok": True}


@router.delete("/api/vendor/projects/{pid}/members/{uid}")
def vendor_remove_project_member(pid: int, uid: int, user: dict = Depends(me)):
    _assert_manager(user, pid)
    db.execute("DELETE FROM project_members WHERE project_id=? AND user_id=?", (pid, uid))
    db.log(user["id"], "project_member_remove", f"project:{pid}", f"user:{uid}")
    return {"ok": True}


# ---------------------------------------------------------------------------
# P1：返修工作台 / 返修管理
# ---------------------------------------------------------------------------

def _rework_item(task: dict, event: dict | None) -> dict:
    event_at = event["created_at"] if event else ""
    doing = bool(event_at and (task.get("updated_at") or "") > event_at)
    return {
        "taskId": task["id"],
        "taskName": task.get("name") or "",
        "projectId": task["project_id"],
        "method": "整体返修" if (event and event.get("scope") in ("whole", "package")) else "单条返修",
        "reason": (event or {}).get("reason") or "质检驳回",
        "times": task.get("rework_count") or 0,
        "annotator": (task.get("assignee_name") or ""),
        "annotatorId": task.get("assignee_id"),
        "status": "返修中" if doing else "待返修",
        "source": "质检拒绝",
        "updatedAt": task.get("updated_at"),
        "submittedAt": (event or {}).get("created_at"),
        # 最近一次打回的质检意见和质检员，返修时一眼看到要改什么
        **_rework_note(task["id"]),
    }


def _rework_note(tid: int) -> dict:
    note = _last_qc_note(tid) or {}
    segs = db.rows(
        "SELECT s.idx, s.qc_note FROM annotation_segments s WHERE s.task_id=? AND s.status='rejected'"
        " AND s.annotation_id=(SELECT id FROM annotations WHERE task_id=? ORDER BY updated_at DESC, id DESC LIMIT 1)"
        " ORDER BY s.idx LIMIT 5", (tid, tid))
    return {
        "comment": note.get("comment") or "",
        "reviewer": note.get("reviewer") or "",
        "segmentNotes": [f"#{s['idx']} {s['qc_note']}" for s in segs if s.get("qc_note")],
    }


@router.get("/api/vendor/projects/{pid}/rework-events")
def vendor_rework_events(pid: int, scope: str = "", reason: str = "", user: dict = Depends(me)):
    """返修列表：以 tasks.rework_count>0 为口径，附最近一次返修事件。"""
    _assert_project(user, pid)
    conds = ["t.project_id=?", "t.deleted=0", "t.rework_count>0", "t.status='annotating'"]
    vals: list = [pid]
    if scope == "mine":
        conds.append("t.assignee_id=?")
        vals.append(user["id"])
    if reason and reason != "all":
        conds.append("COALESCE(e.reason,'')=?")
        vals.append(reason)
    items = db.rows(
        "SELECT t.*,a.name assignee_name FROM tasks t LEFT JOIN users a ON a.id=t.assignee_id"
        " LEFT JOIN rework_events e ON e.id=(SELECT MAX(id) FROM rework_events WHERE task_id=t.id)"
        " WHERE " + " AND ".join(conds) + " ORDER BY t.updated_at DESC, t.id DESC LIMIT 300",
        tuple(vals),
    )
    # 最近事件单独取，保证 reason/scope 与筛选一致
    out = []
    for t in items:
        ev = db.row(
            "SELECT * FROM rework_events WHERE task_id=? ORDER BY id DESC LIMIT 1", (t["id"],)
        )
        out.append(_rework_item(t, ev))
    return {"items": out}


@router.post("/api/vendor/rework/{tid}/assign")
def vendor_assign_rework(tid: int, body: dict, user: dict = Depends(me)):
    """把返修任务分配给标注员（返修管理页批量分配）。"""
    task = db.row("SELECT * FROM tasks WHERE id=? AND deleted=0", (tid,))
    if not task:
        raise HTTPException(404, "任务不存在")
    _assert_manager(user, task["project_id"])
    uid = body.get("annotatorId") or body.get("assigneeId")
    if not uid:
        raise HTTPException(400, "请选择标注员")
    target = db.row("SELECT * FROM users WHERE id=? AND status='active'", (int(uid),))
    if not target:
        raise HTTPException(404, "标注员不存在或已停用")
    db.execute("UPDATE tasks SET assignee_id=?, updated_at=? WHERE id=?", (target["id"], db.now(), tid))
    db.notify(target["id"], "返修任务分配", f"任务 #{tid} 已分配给你返修", "rework", f"#/vendor/project/{task['project_id']}/rework")
    db.log(user["id"], "rework_assign", f"task:{tid}", target["username"])
    return {"ok": True, "taskId": tid, "annotatorId": target["id"]}


# ---------------------------------------------------------------------------
# P1：交付批次创建与验收
# ---------------------------------------------------------------------------

def _next_batch_code(pid: int) -> str:
    from datetime import datetime
    base = "B" + datetime.now().strftime("%Y%m%d%H%M%S")
    code = base
    n = 1
    while db.row("SELECT 1 FROM delivery_batches WHERE project_id=? AND code=?", (pid, code)):
        n += 1
        code = f"{base}{n}"
    return code


@router.post("/api/vendor/projects/{pid}/deliveries/batches")
def vendor_create_batch(pid: int, body: dict, user: dict = Depends(me)):
    _assert_manager(user, pid)
    name = (body.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "批次名称不能为空")
    code = (body.get("code") or _next_batch_code(pid)).strip()
    task_count = int(body.get("tasks") or body.get("taskCount") or 0)
    hours = float(body.get("hours") or 0)
    ts = db.now()
    bid = db.execute(
        "INSERT INTO delivery_batches(project_id,code,name,task_count,hours,status,created_by,created_at,updated_at)"
        " VALUES(?,?,?,?,?,?,?,?,?)",
        (pid, code, name, task_count, hours, "pending", user["id"], ts, ts),
    )
    for node in body.get("nodes") or []:
        if not isinstance(node, dict):
            continue
        nid = db.execute(
            "INSERT INTO delivery_nodes(batch_id,project_id,name,task_count,hours,status,acceptor,created_at)"
            " VALUES(?,?,?,?,?,?,?,?)",
            (bid, pid, str(node.get("name") or f"节点 {len(node)}"), int(node.get("tasks") or 0),
             float(node.get("hours") or 0), "pending", "", ts),
        )
        if node.get("acceptorId") or node.get("acceptor_id"):
            _set_node_acceptor(db.row("SELECT * FROM delivery_nodes WHERE id=?", (nid,)),
                               node.get("acceptorId", node.get("acceptor_id")))
    db.log(user["id"], "delivery_create", f"batch:{bid}", code)
    return {"ok": True, "id": bid, "code": code, "status": "pending", "statusLabel": BATCH_STATUS_LABEL["pending"]}


@router.post("/api/vendor/projects/{pid}/deliveries/nodes")
def vendor_create_node(pid: int, body: dict, user: dict = Depends(me)):
    _assert_manager(user, pid)
    name = (body.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "节点名称不能为空")
    bid = body.get("batchId") or body.get("batch_id")
    if bid and not db.row("SELECT id FROM delivery_batches WHERE id=? AND project_id=?", (int(bid), pid)):
        raise HTTPException(400, "批次不存在或不属于该项目")
    nid = db.execute(
        "INSERT INTO delivery_nodes(batch_id,project_id,name,task_count,hours,status,acceptor,created_at)"
        " VALUES(?,?,?,?,?,?,?,?)",
        (int(bid) if bid else None, pid, name, int(body.get("tasks") or 0),
         float(body.get("hours") or 0), "pending", "", db.now()),
    )
    if body.get("acceptorId") or body.get("acceptor_id"):
        _set_node_acceptor(db.row("SELECT * FROM delivery_nodes WHERE id=?", (nid,)),
                           body.get("acceptorId", body.get("acceptor_id")))
    db.log(user["id"], "delivery_node_create", f"node:{nid}", name)
    batch = db.row("SELECT code FROM delivery_batches WHERE id=?", (int(bid),)) if bid else None
    return {"ok": True, "id": nid, "status": "pending", "statusLabel": NODE_STATUS_LABEL["pending"],
            "node": _node_out(db.row("SELECT * FROM delivery_nodes WHERE id=?", (nid,)),
                              batch["code"] if batch else "")}


@router.post("/api/vendor/deliveries/{bid}/accept")
def vendor_accept_batch(bid: int, body: dict, user: dict = Depends(me)):
    """平台/项目验收：通过或驳回一个交付批次，同步更新其节点。"""
    b = db.row("SELECT * FROM delivery_batches WHERE id=?", (bid,))
    if not b:
        raise HTTPException(404, "交付批次不存在")
    _assert_manager(user, b["project_id"], "仅项目管理者或平台验收员可验收")
    result = body.get("result") or ""
    if result not in ("approved", "rejected"):
        raise HTTPException(400, "验收结论必须为 approved 或 rejected")
    score = body.get("score")
    comment = (body.get("comment") or "").strip()
    status = "approved" if result == "approved" else "rejected"
    db.execute(
        "UPDATE delivery_batches SET status=?, acceptor_id=?, updated_at=? WHERE id=?",
        (status, user["id"], db.now(), bid),
    )
    db.execute(
        "UPDATE delivery_nodes SET status=? WHERE batch_id=?",
        (status, bid),
    )
    db.log(user["id"], "delivery_accept", f"batch:{bid}",
           f"{result} · {score if score is not None else ''} · {comment}")
    return {
        "ok": True, "result": result,
        "status": status, "statusLabel": BATCH_STATUS_LABEL.get(status, status),
        "nodeStatus": NODE_STATUS_LABEL.get(status, status),
    }


# ---------------------------------------------------------------------------
# P1：邀请与审批
# ---------------------------------------------------------------------------

def _invitation_out(inv: dict) -> dict:
    org = db.row("SELECT name FROM orgs WHERE id=?", (inv["org_id"],)) if inv.get("org_id") else None
    team = db.row("SELECT name FROM teams WHERE id=?", (inv["team_id"],)) if inv.get("team_id") else None
    return {
        "id": inv["id"],
        "token": inv["token"],
        "link": f"/invite/{inv['token']}",
        "orgId": inv.get("org_id"),
        "org": org["name"] if org else "",
        "dept": team["name"] if team else (inv.get("note") or "未指定"),
        "role": inv["role"],
        "roleLabel": auth.PLATFORM_ROLES.get(inv["role"], inv["role"]),
        "mode": inv["mode"],
        "modeLabel": "需审批" if inv["mode"] == "approval" else "自动加入",
        "name": inv.get("name") or "",
        "status": inv["status"],
        "statusLabel": {
            "pending": "待审批", "accepted": "已加入", "rejected": "已拒绝",
            "expired": "已过期", "active": "已生效",
        }.get(inv["status"], inv["status"]),
        "createdAt": inv["created_at"],
        "expiresAt": inv.get("expires_at"),
        "uses": 0,
    }


@router.get("/api/vendor/org/invitations")
def vendor_invitations(status: str = "", mode: str = "", user: dict = Depends(me)):
    conds = ["1=1"]
    vals: list = []
    if user.get("tenant_id"):
        conds.append("tenant_id=?")
        vals.append(user["tenant_id"])
    if status:
        conds.append("status=?")
        vals.append(status)
    if mode:
        conds.append("mode=?")
        vals.append(mode)
    items = db.rows(
        "SELECT * FROM invitations WHERE " + " AND ".join(conds) + " ORDER BY id DESC LIMIT 200",
        tuple(vals),
    )
    return {"invitations": [_invitation_out(i) for i in items]}


@router.post("/api/vendor/org/invitations")
def vendor_create_invitation(body: dict, user: dict = Depends(me)):
    import secrets
    from datetime import datetime, timedelta
    mode = "approval" if (body.get("mode") in ("approval", "需审批")) else "direct"
    role = body.get("role") or "annotator"
    if role not in auth.PLATFORM_ROLES:
        role = "annotator"
    days = int(body.get("expireDays") or body.get("days") or 3)
    expires = (datetime.now() + timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")
    token = secrets.token_hex(8)
    iid = db.execute(
        "INSERT INTO invitations(token,tenant_id,org_id,team_id,role,name,mode,status,invited_by,note,created_at,expires_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        (token, user.get("tenant_id") or 0, user.get("org_id"), None, role,
         (body.get("name") or "").strip(), mode, "pending" if mode == "approval" else "active",
         user["id"], (body.get("dept") or body.get("note") or "").strip(), db.now(), expires),
    )
    db.log(user["id"], "invitation_create", f"invitation:{iid}", f"{mode} · {role}")
    inv = db.row("SELECT * FROM invitations WHERE id=?", (iid,))
    return {"ok": True, "invitation": _invitation_out(inv)}


@router.post("/api/vendor/invitations/{iid}/decide")
def vendor_decide_invitation(iid: int, body: dict, user: dict = Depends(me)):
    inv = db.row("SELECT * FROM invitations WHERE id=?", (iid,))
    if not inv:
        raise HTTPException(404, "邀请不存在")
    result = body.get("result") or ""
    if result not in ("approved", "rejected"):
        raise HTTPException(400, "审批结论必须为 approved 或 rejected")
    status = "accepted" if result == "approved" else "rejected"
    db.execute(
        "UPDATE invitations SET status=?, decided_by=?, decided_at=? WHERE id=?",
        (status, user["id"], db.now(), iid),
    )
    db.log(user["id"], "invitation_decide", f"invitation:{iid}", result)
    return {"ok": True, "status": status}


# ---------------------------------------------------------------------------
# P1：权限矩阵
# ---------------------------------------------------------------------------

VENDOR_ROLES = ["组织管理员", "项目经理", "标注员", "质检员", "验收员"]
VENDOR_PERMISSIONS: list[tuple[str, str, str, list[str]]] = [
    ("组织", "settings_edit", "编辑组织设置", ["组织管理员"]),
    ("组织", "settings_view", "查看组织设置", ["组织管理员"]),
    ("组织", "suborg:create", "创建子组织", ["组织管理员"]),
    ("组织", "suborg:manage", "管理子组织", ["组织管理员"]),
    ("成员", "member:invite", "邀请成员", ["组织管理员"]),
    ("成员", "member:remove", "移除成员", ["组织管理员"]),
    ("成员", "member:disable", "禁用成员", ["组织管理员"]),
    ("成员", "member:enable", "启用成员", ["组织管理员"]),
    ("成员", "role_assign", "分配角色", ["组织管理员"]),
    ("成员", "member:list", "查看成员列表", ["组织管理员", "项目经理"]),
    ("部门", "dept:create", "创建部门", ["组织管理员"]),
    ("部门", "dept:edit", "编辑部门", ["组织管理员"]),
    ("部门", "dept:delete", "删除部门", ["组织管理员"]),
    ("部门", "member_move", "移动成员", ["组织管理员"]),
    ("项目", "project:create", "创建项目", ["组织管理员", "项目经理"]),
    ("项目", "project:edit", "编辑项目", ["组织管理员", "项目经理"]),
    ("项目", "project:delete", "删除项目", ["组织管理员"]),
    ("项目", "project:view", "查看项目", ["组织管理员", "项目经理", "标注员", "质检员", "验收员"]),
    ("项目", "project:share", "分享项目", ["组织管理员", "项目经理"]),
    ("任务", "task:assign", "分配任务", ["组织管理员", "项目经理"]),
    ("任务", "task:export", "导出任务", ["组织管理员", "项目经理", "验收员"]),
    ("任务", "task:view", "查看任务", ["组织管理员", "项目经理", "标注员", "质检员", "验收员"]),
    ("标注", "annotation:submit", "提交标注", ["组织管理员", "项目经理", "标注员"]),
    ("标注", "annotation:review", "质检标注", ["组织管理员", "项目经理", "质检员"]),
    ("标注", "annotation:accept", "验收标注", ["组织管理员", "项目经理", "验收员"]),
    ("BPO", "partner_manage", "服务商管理", ["组织管理员"]),
    ("BPO", "task_receive", "接收外部任务", ["组织管理员"]),
    ("系统", "audit_view", "查看审计日志", ["组织管理员"]),
    ("系统", "audit_export", "导出审计日志", ["组织管理员"]),
    ("系统", "integration", "集成配置", ["组织管理员"]),
    ("平台", "org_create", "创建组织", []),
    ("平台", "org_manage", "管理组织", []),
    ("平台", "admin_manage", "管理员管理", []),
    ("平台", "platform:config", "平台配置", []),
]
PERMISSION_MATRIX_KEY = "vendor.permission_matrix"


def _load_permission_matrix() -> dict[str, list[str]]:
    raw = db.row("SELECT value FROM settings WHERE key=?", (PERMISSION_MATRIX_KEY,))
    if raw:
        try:
            data = json.loads(raw["value"])
            if isinstance(data, dict):
                return {r: list(data.get(r) or []) for r in VENDOR_ROLES}
        except (TypeError, ValueError):
            pass
    return {r: [row[1] for row in VENDOR_PERMISSIONS if r in row[3]] for r in VENDOR_ROLES}


@router.get("/api/vendor/permissions")
def vendor_permissions(user: dict = Depends(me)):
    matrix = _load_permission_matrix()
    items = [{
        "group": group,
        "code": code,
        "label": label,
        "roles": {r: code in matrix.get(r, []) for r in VENDOR_ROLES},
    } for group, code, label, _ in VENDOR_PERMISSIONS]
    return {"roles": VENDOR_ROLES, "permissions": items}


@router.put("/api/vendor/permissions")
def vendor_save_permissions(body: dict, user: dict = Depends(me)):
    if not (auth.is_admin(user) or user["platform_role"] == "tenant_admin"):
        raise HTTPException(403, "仅组织管理员可修改权限矩阵")
    updates = body.get("updates") or []
    if isinstance(body.get("role"), str) and body.get("code"):
        updates = [{"role": body["role"], "code": body["code"], "allowed": bool(body.get("allowed"))}]
    if not isinstance(updates, list) or not updates:
        raise HTTPException(400, "没有需要更新的权限")
    matrix = _load_permission_matrix()
    valid_codes = {row[1] for row in VENDOR_PERMISSIONS}
    for up in updates:
        if not isinstance(up, dict):
            continue
        role = up.get("role")
        code = up.get("code")
        if role not in VENDOR_ROLES or code not in valid_codes:
            continue
        perms = set(matrix.get(role) or [])
        if up.get("allowed"):
            perms.add(code)
        else:
            perms.discard(code)
        matrix[role] = sorted(perms)
    db.execute(
        "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (PERMISSION_MATRIX_KEY, json.dumps(matrix, ensure_ascii=False)),
    )
    db.log(user["id"], "permission_update", "vendor.matrix", str(len(updates)))
    return {"ok": True, "roles": VENDOR_ROLES, "matrix": matrix}


# ---------------------------------------------------------------------------
# P2：统计 / 错题 / 项目配置 / 考试 / 台本评审
# ---------------------------------------------------------------------------

PROJECT_CONFIG_KEY = "vendor.project_config.{}"
DEFAULT_INVALID_REASONS = [
    "底噪", "没有人说话", "音频内容不全", "声音听不清", "音频经过特殊处理", "直接读本",
    "敏感内容", "无声音", "非目标语种", "数据缺失", "多人说话", "唱歌/表演性语言", "错读",
]


def _json_load(raw, default):
    """宽松解析 JSON 字段：空值或格式错误时回退默认值。"""
    if raw is None or raw == "":
        return default
    try:
        value = json.loads(raw) if isinstance(raw, str) else raw
        return default if value is None else value
    except (TypeError, ValueError):
        return default


def _setting_get(key: str, default):
    r = db.row("SELECT value FROM settings WHERE key=?", (key,))
    return default if not r else _json_load(r.get("value"), default)


def _setting_put(key: str, value) -> None:
    db.execute(
        "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (key, json.dumps(value, ensure_ascii=False)),
    )


def _scope_ids(user: dict, pid: int = 0) -> list[int]:
    """统计范围：指定项目时校验权限，否则取当前账号可见项目。"""
    if pid:
        _assert_project(user, pid)
        return [pid]
    return auth.visible_project_ids(user)


def _marks(ids: list[int]) -> str:
    return ",".join("?" * len(ids)) if ids else "NULL"


def _seconds_to_hours(sec) -> float:
    return round(float(sec or 0) / 3600, 2)


def _task_scope_where(role: str, ids: list[int]) -> tuple[str, tuple]:
    """按角色生成任务过滤条件：标注员=我领取的，质检员=我质检的。"""
    role = role if role in ("annotator", "reviewer") else "annotator"
    marks = _marks(ids)
    if role == "annotator":
        return f"t.assignee_id=? AND t.project_id IN ({marks}) AND t.deleted=0", ()
    return f"t.reviewer_id=? AND t.project_id IN ({marks}) AND t.deleted=0", ()


@router.get("/api/vendor/stats/my")
def vendor_my_stats(project_id: int = 0, role: str = "annotator", user: dict = Depends(me)):
    """我的统计：标注/质检视角的任务量、时长、返工与近 7 日趋势。"""
    role = role if role in ("annotator", "reviewer") else "annotator"
    ids = _scope_ids(user, project_id)
    if not ids:
        return {
            "role": role, "projectId": project_id or 0, "totalTasks": 0, "totalSeconds": 0,
            "totalHours": 0, "doneTasks": 0, "submittedTasks": 0, "reworkTasks": 0,
            "validTasks": 0, "rejectCount": 0, "qcTotal": 0, "qcPass": 0, "qcPassRate": 0,
            "trend": [], "projectRows": [],
        }
    where_role, _ = _task_scope_where(role, ids)
    args = (user["id"], *ids)
    where = where_role
    agg = db.row(
        "SELECT COUNT(*) total, COALESCE(SUM(t.duration),0) seconds,"
        " SUM(CASE WHEN t.status='done' THEN 1 ELSE 0 END) done,"
        " SUM(CASE WHEN t.status IN ('submitted','review') THEN 1 ELSE 0 END) submitted,"
        " SUM(CASE WHEN t.rework_count>0 THEN 1 ELSE 0 END) rework,"
        " SUM(CASE WHEN t.status IN ('review_done','done') THEN 1 ELSE 0 END) valid,"
        " SUM(CASE WHEN t.status IN ('submitted','review','review_done','done') THEN t.duration ELSE 0 END) submit_seconds,"
        " SUM(CASE WHEN t.status IN ('review_done','done') THEN t.duration ELSE 0 END) pass_seconds"
        f" FROM tasks t WHERE {where}",
        args,
    ) or {}
    qc = db.row(
        "SELECT COUNT(*) c, SUM(CASE WHEN q.result='approved' THEN 1 ELSE 0 END) ok"
        " FROM qc_records q JOIN tasks t ON t.id=q.task_id"
        f" WHERE {where}",
        args,
    ) or {}
    rejected = db.row(
        "SELECT COUNT(*) c FROM qc_records q JOIN tasks t ON t.id=q.task_id"
        f" WHERE {where} AND q.result='rejected'",
        args,
    ) or {}
    qc_total = qc.get("c") or 0
    trend = []
    today = date.today()
    for i in range(6, -1, -1):
        day = (today - timedelta(days=i)).strftime("%Y-%m-%d")
        r = db.row(
            "SELECT COUNT(*) c,"
            " SUM(CASE WHEN t.status IN ('submitted','review','review_done','done') THEN 1 ELSE 0 END) submitted,"
            " SUM(CASE WHEN t.rework_count>0 THEN 1 ELSE 0 END) rework,"
            " COALESCE(SUM(t.duration),0) seconds"
            f" FROM tasks t WHERE {where} AND substr(t.updated_at,1,10)=?",
            args + (day,),
        ) or {}
        trend.append({
            "day": day,
            "label": day[5:],
            "tasks": r.get("c") or 0,
            "submitted": r.get("submitted") or 0,
            "rework": r.get("rework") or 0,
            "seconds": round(r.get("seconds") or 0),
        })
    project_rows = db.rows(
        "SELECT t.project_id pid, p.name name, COUNT(*) total,"
        " COALESCE(SUM(t.duration),0) seconds,"
        " SUM(CASE WHEN t.status='done' THEN 1 ELSE 0 END) done,"
        " SUM(CASE WHEN t.rework_count>0 THEN 1 ELSE 0 END) rework"
        f" FROM tasks t JOIN projects p ON p.id=t.project_id WHERE {where}"
        " GROUP BY t.project_id ORDER BY total DESC",
        args,
    )
    return {
        "role": role,
        "projectId": project_id or 0,
        "totalTasks": agg.get("total") or 0,
        "totalSeconds": round(agg.get("seconds") or 0),
        "totalHours": _seconds_to_hours(agg.get("seconds")),
        "doneTasks": agg.get("done") or 0,
        "submittedTasks": agg.get("submitted") or 0,
        "reworkTasks": agg.get("rework") or 0,
        "validTasks": agg.get("valid") or 0,
        "validSeconds": round(agg.get("pass_seconds") or 0),
        "submitSeconds": round(agg.get("submit_seconds") or 0),
        "passSeconds": round(agg.get("pass_seconds") or 0),
        "rejectCount": rejected.get("c") or 0,
        "qcTotal": qc_total,
        "qcPass": qc.get("ok") or 0,
        "qcPassRate": round((qc.get("ok") or 0) / qc_total * 100, 1) if qc_total else 0,
        "trend": trend,
        "projectRows": [{
            "id": r["pid"],
            "name": r["name"],
            "tasks": r["total"] or 0,
            "seconds": round(r["seconds"] or 0),
            "done": r["done"] or 0,
            "rework": r["rework"] or 0,
        } for r in project_rows],
    }


@router.get("/api/vendor/stats/org")
def vendor_org_stats(project_id: int = 0, role: str = "annotator", user: dict = Depends(me)):
    """团队工作统计：按成员汇总任务量、时长与返工，用于排行榜与按日明细。"""
    role = role if role in ("annotator", "reviewer") else "annotator"
    ids = _scope_ids(user, project_id)
    if not ids:
        return {"role": role, "projectId": project_id or 0, "ranking": [], "totals": {}, "trend": []}
    if project_id:
        members = db.rows(
            "SELECT u.id,u.name,u.username,u.platform_role FROM users u"
            " JOIN project_members m ON m.user_id=u.id"
            " WHERE m.project_id=? AND u.status='active' ORDER BY u.id",
            (project_id,),
        )
    else:
        conds, vals = ["u.status='active'"], []
        if user.get("org_id") and not auth.is_admin(user):
            conds.append("u.org_id=?")
            vals.append(user["org_id"])
        members = db.rows(
            "SELECT u.id,u.name,u.username,u.platform_role FROM users u"
            " WHERE " + " AND ".join(conds) + " ORDER BY u.id",
            tuple(vals),
        )
    where_role, _ = _task_scope_where(role, ids)
    ranking = []
    for m in members:
        args = (m["id"], *ids)
        agg = db.row(
            "SELECT COUNT(*) total, COALESCE(SUM(t.duration),0) seconds,"
            " SUM(CASE WHEN t.status='done' THEN 1 ELSE 0 END) done,"
            " SUM(CASE WHEN t.status IN ('submitted','review') THEN 1 ELSE 0 END) submitted,"
            " SUM(CASE WHEN t.rework_count>0 THEN 1 ELSE 0 END) rework"
            f" FROM tasks t WHERE {where_role}",
            args,
        ) or {}
        if not (agg.get("total") or 0):
            continue
        ranking.append({
            "userId": m["id"],
            "name": m["name"],
            "account": m["username"],
            "role": m["platform_role"],
            "tasks": agg.get("total") or 0,
            "seconds": round(agg.get("seconds") or 0),
            "done": agg.get("done") or 0,
            "submitted": agg.get("submitted") or 0,
            "rework": agg.get("rework") or 0,
        })
    ranking.sort(key=lambda r: (-r["tasks"] if role == "reviewer" else -r["seconds"], r["name"]))
    for i, r in enumerate(ranking, start=1):
        r["rank"] = i
    totals = {
        "members": len(ranking),
        "tasks": sum(r["tasks"] for r in ranking),
        "seconds": sum(r["seconds"] for r in ranking),
        "done": sum(r["done"] for r in ranking),
        "rework": sum(r["rework"] for r in ranking),
    }
    trend = []
    today = date.today()
    marks = _marks(ids)
    for i in range(6, -1, -1):
        day = (today - timedelta(days=i)).strftime("%Y-%m-%d")
        r = db.row(
            "SELECT COUNT(*) c,"
            " SUM(CASE WHEN t.status IN ('submitted','review','review_done','done') THEN 1 ELSE 0 END) submitted,"
            " COALESCE(SUM(t.duration),0) seconds"
            f" FROM tasks t WHERE t.project_id IN ({marks}) AND t.deleted=0"
            " AND substr(t.created_at,1,10)=?",
            (*ids, day),
        ) or {}
        trend.append({
            "day": day,
            "label": day[5:],
            "tasks": r.get("c") or 0,
            "submitted": r.get("submitted") or 0,
            "seconds": round(r.get("seconds") or 0),
        })
    return {"role": role, "projectId": project_id or 0, "ranking": ranking, "totals": totals, "trend": trend}


@router.get("/api/vendor/projects/{pid}/quality")
def vendor_quality(pid: int, user: dict = Depends(me)):
    """供应商质效看板：上传→标注→质检→验收全链路漏斗与人员维度。"""
    _assert_project(user, pid)
    base = "SELECT COUNT(*) c, COALESCE(SUM(t.duration),0) s FROM tasks t WHERE t.project_id=? AND t.deleted=0"
    upload = db.row(base, (pid,)) or {}
    ann_submitted = db.row(
        base + " AND t.status IN ('submitted','review','review_done','done')", (pid,)
    ) or {}
    ann_passed = db.row(base + " AND t.status IN ('review_done','done')", (pid,)) or {}
    qc_submitted = db.row(
        "SELECT COUNT(DISTINCT q.task_id) c, COALESCE(SUM(t.duration),0) s"
        " FROM qc_records q JOIN tasks t ON t.id=q.task_id"
        " WHERE t.project_id=? AND t.deleted=0",
        (pid,),
    ) or {}
    qc_passed = db.row(
        "SELECT COUNT(DISTINCT q.task_id) c, COALESCE(SUM(t.duration),0) s"
        " FROM qc_records q JOIN tasks t ON t.id=q.task_id"
        " WHERE t.project_id=? AND t.deleted=0 AND q.result='approved'",
        (pid,),
    ) or {}
    acc_submitted = db.row(
        "SELECT COUNT(DISTINCT a.task_id) c, COALESCE(SUM(t.duration),0) s"
        " FROM acceptance_records a JOIN tasks t ON t.id=a.task_id"
        " WHERE t.project_id=? AND t.deleted=0",
        (pid,),
    ) or {}
    acc_passed = db.row(
        "SELECT COUNT(DISTINCT a.task_id) c, COALESCE(SUM(t.duration),0) s"
        " FROM acceptance_records a JOIN tasks t ON t.id=a.task_id"
        " WHERE t.project_id=? AND t.deleted=0 AND a.result='approved'",
        (pid,),
    ) or {}
    upload_sec = upload.get("s") or 0
    ann_sub_sec = ann_submitted.get("s") or 0
    ann_pass_sec = ann_passed.get("s") or 0
    qc_sub_sec = qc_submitted.get("s") or 0
    qc_pass_sec = qc_passed.get("s") or 0
    acc_sub_sec = acc_submitted.get("s") or 0
    acc_pass_sec = acc_passed.get("s") or 0

    def _pct(value: int, total_: int) -> float:
        return round(value / total_ * 100, 1) if total_ else 0

    people_ann = db.rows(
        "SELECT u.id,u.name, COUNT(*) tasks, COALESCE(SUM(t.duration),0) seconds"
        " FROM tasks t JOIN users u ON u.id=t.assignee_id"
        " WHERE t.project_id=? AND t.deleted=0 AND t.assignee_id IS NOT NULL"
        " GROUP BY u.id ORDER BY seconds DESC LIMIT 30",
        (pid,),
    )
    people_qc = db.rows(
        "SELECT u.id,u.name, COUNT(*) tasks, COALESCE(SUM(t.duration),0) seconds"
        " FROM tasks t JOIN users u ON u.id=t.reviewer_id"
        " WHERE t.project_id=? AND t.deleted=0 AND t.reviewer_id IS NOT NULL"
        " GROUP BY u.id ORDER BY seconds DESC LIMIT 30",
        (pid,),
    )
    trend = []
    today = date.today()
    for i in range(6, -1, -1):
        day = (today - timedelta(days=i)).strftime("%Y-%m-%d")
        created = db.row(
            "SELECT COUNT(*) c, COALESCE(SUM(duration),0) s FROM tasks"
            " WHERE project_id=? AND deleted=0 AND substr(created_at,1,10)=?",
            (pid, day),
        ) or {}
        reviewed = db.row(
            "SELECT COUNT(*) c FROM qc_records q JOIN tasks t ON t.id=q.task_id"
            " WHERE t.project_id=? AND substr(q.created_at,1,10)=?",
            (pid, day),
        ) or {}
        trend.append({
            "day": day, "label": day[5:],
            "uploaded": created.get("c") or 0,
            "seconds": round(created.get("s") or 0),
            "reviewed": reviewed.get("c") or 0,
        })
    return {
        "projectId": pid,
        "cards": [
            {"label": "总上传时长", "value": _seconds_to_hours(upload_sec), "sub": f"任务 {upload.get('c') or 0} 条"},
            {"label": "标注提交时长", "value": _seconds_to_hours(ann_sub_sec), "sub": f"任务 {ann_submitted.get('c') or 0} 条 · 完成率 {_pct(ann_sub_sec, upload_sec)}%"},
            {"label": "标注通过时长", "value": _seconds_to_hours(ann_pass_sec), "sub": f"任务 {ann_passed.get('c') or 0} 条 · 占提交 {_pct(ann_pass_sec, ann_sub_sec)}%"},
            {"label": "质检通过时长", "value": _seconds_to_hours(qc_pass_sec), "sub": f"任务 {qc_passed.get('c') or 0} 条 · 占质检 {_pct(qc_pass_sec, qc_sub_sec)}%"},
            {"label": "验收通过时长", "value": _seconds_to_hours(acc_pass_sec), "sub": f"任务 {acc_passed.get('c') or 0} 条 · 占验收 {_pct(acc_pass_sec, acc_sub_sec)}%"},
        ],
        "funnel": {
            "base": {"label": "总上传时长", "count": upload.get("c") or 0, "hours": _seconds_to_hours(upload_sec), "pct": 100.0},
            "groups": [
                {
                    "title": "标注环节",
                    "rows": [
                        {"label": "标注提交时长", "count": ann_submitted.get("c") or 0, "hours": _seconds_to_hours(ann_sub_sec), "pct": _pct(ann_sub_sec, upload_sec)},
                        {"label": "标注通过时长", "count": ann_passed.get("c") or 0, "hours": _seconds_to_hours(ann_pass_sec), "pct": _pct(ann_pass_sec, upload_sec)},
                    ],
                },
                {
                    "title": "质检环节",
                    "rows": [
                        {"label": "质检提交时长", "count": qc_submitted.get("c") or 0, "hours": _seconds_to_hours(qc_sub_sec), "pct": _pct(qc_sub_sec, upload_sec)},
                        {"label": "质检通过时长", "count": qc_passed.get("c") or 0, "hours": _seconds_to_hours(qc_pass_sec), "pct": _pct(qc_pass_sec, upload_sec)},
                    ],
                },
                {
                    "title": "验收环节",
                    "rows": [
                        {"label": "验收提交时长", "count": acc_submitted.get("c") or 0, "hours": _seconds_to_hours(acc_sub_sec), "pct": _pct(acc_sub_sec, upload_sec)},
                        {"label": "验收通过时长", "count": acc_passed.get("c") or 0, "hours": _seconds_to_hours(acc_pass_sec), "pct": _pct(acc_pass_sec, upload_sec)},
                    ],
                },
            ],
        },
        "people": {
            "annotator": [{"id": r["id"], "name": r["name"], "tasks": r["tasks"], "seconds": round(r["seconds"]), "hours": _seconds_to_hours(r["seconds"])} for r in people_ann],
            "reviewer": [{"id": r["id"], "name": r["name"], "tasks": r["tasks"], "seconds": round(r["seconds"]), "hours": _seconds_to_hours(r["seconds"])} for r in people_qc],
        },
        "trend": trend,
    }


def _mistake_rows(role: str, ids: list[int], user: dict, project_id: int) -> list[dict]:
    """查询错题来源：质检驳回记录，按标注员/质检员视角过滤。"""
    marks = _marks(ids)
    conds = ["q.result='rejected'", "t.deleted=0", f"t.project_id IN ({marks})"]
    args: list = list(ids)
    if role == "annotator":
        conds.append("t.assignee_id=?")
        args.append(user["id"])
    elif role != "square":
        conds.append("q.reviewer_id=?")
        args.append(user["id"])
    if project_id:
        conds.append("t.project_id=?")
        args.append(project_id)
    return db.rows(
        "SELECT q.id,q.task_id,q.error_types,q.comment,q.score,q.item_index,q.created_at,"
        " t.name task_name,t.project_id,p.name project_name,"
        " ua.name annotator_name,ur.name reviewer_name"
        " FROM qc_records q JOIN tasks t ON t.id=q.task_id"
        " LEFT JOIN projects p ON p.id=t.project_id"
        " LEFT JOIN users ua ON ua.id=t.assignee_id"
        " LEFT JOIN users ur ON ur.id=q.reviewer_id"
        " WHERE " + " AND ".join(conds) +
        " ORDER BY q.id DESC LIMIT 500",
        tuple(args),
    )


def _mistake_out(r: dict, learned: set) -> dict:
    types = _json_load(r.get("error_types"), [])
    return {
        "id": r["id"],
        "taskId": r["task_id"],
        "taskName": r.get("task_name") or "",
        "projectId": r.get("project_id"),
        "projectName": r.get("project_name") or "",
        "annotator": r.get("annotator_name") or "",
        "reviewer": r.get("reviewer_name") or "",
        "type": types[0] if types else "其他",
        "types": types,
        "desc": r.get("comment") or "",
        "score": r.get("score") or 0,
        "createdAt": r.get("created_at") or "",
        "status": "已学习" if r["id"] in learned else "待学习",
        "learned": r["id"] in learned,
    }


@router.get("/api/vendor/mistakes")
def vendor_mistakes(scope: str = "mine", role: str = "annotator", project_id: int = 0,
                    user: dict = Depends(me)):
    """错题集 / 错题广场：数据来自质检驳回记录，学习状态存于个人偏好。"""
    ids = _scope_ids(user, project_id)
    if not ids:
        return {"items": [], "byType": [], "total": 0, "learnedCount": 0}
    learned = set(_json_load(_setting_get_for_user(user["id"]).get("mistake_learned"), []))
    if scope == "square":
        if user["platform_role"] not in (
            "platform_admin", "tenant_admin", "project_manager", "reviewer",
        ) and not auth.is_admin(user):
            raise HTTPException(403, "仅管理类角色可查看错题广场")
        rows_ = _mistake_rows("square", ids, user, project_id)
    else:
        rows_ = _mistake_rows(role if role in ("annotator", "reviewer") else "annotator", ids, user, project_id)
    items = [_mistake_out(r, learned) for r in rows_]
    counts: dict[str, int] = {}
    for it in items:
        for t in (it["types"] or ["其他"]):
            counts[t] = counts.get(t, 0) + 1
    return {
        "items": items,
        "byType": [{"type": k, "count": v} for k, v in sorted(counts.items(), key=lambda x: -x[1])],
        "total": len(items),
        "learnedCount": sum(1 for it in items if it["learned"]),
    }


def _setting_get_for_user(uid: int) -> dict:
    return db.pref_get(uid)


@router.post("/api/vendor/mistakes/{qid}/learn")
def vendor_learn_mistake(qid: int, body: dict, user: dict = Depends(me)):
    """标记/取消错题学习状态；幂等，重复提交不报错。"""
    rec = db.row("SELECT id FROM qc_records WHERE id=?", (qid,))
    if not rec:
        raise HTTPException(404, "错题记录不存在")
    learned = set(_json_load(_setting_get_for_user(user["id"]).get("mistake_learned"), []))
    want = bool(body.get("learned", True))
    if want:
        learned.add(qid)
    else:
        learned.discard(qid)
    prefs = _setting_get_for_user(user["id"])
    prefs["mistake_learned"] = sorted(learned)
    db.execute(
        "INSERT INTO user_preferences(user_id,data,updated_at) VALUES(?,?,?)"
        " ON CONFLICT(user_id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at",
        (user["id"], json.dumps(prefs, ensure_ascii=False), db.now()),
    )
    return {"ok": True, "id": qid, "learned": want, "status": "已学习" if want else "待学习"}


@router.get("/api/vendor/projects/{pid}/config")
def vendor_project_config(pid: int, user: dict = Depends(me)):
    """项目配置：上传人自动分配标注员 + 项目无效原因白名单。"""
    _assert_project(user, pid)
    saved = _setting_get(PROJECT_CONFIG_KEY.format(pid), {}) or {}
    return {
        "projectId": pid,
        "uploaderAsAnnotator": bool(saved.get("uploaderAsAnnotator", True)),
        "invalidReasons": saved.get("invalidReasons") or [],
        "allReasons": DEFAULT_INVALID_REASONS,
        "canEdit": _is_manager(user, pid),
        "updatedAt": saved.get("updatedAt") or "",
    }


@router.put("/api/vendor/projects/{pid}/config")
def vendor_save_project_config(pid: int, body: dict, user: dict = Depends(me)):
    """保存项目配置；仅项目管理者可写，重复保存覆盖同一 key。"""
    _assert_manager(user, pid)
    reasons = body.get("invalidReasons")
    if reasons is None:
        reasons = []
    if not isinstance(reasons, list) or any(not isinstance(r, str) for r in reasons):
        raise HTTPException(400, "无效原因必须为字符串数组")
    allowed = [r for r in reasons if r in DEFAULT_INVALID_REASONS]
    payload = {
        "uploaderAsAnnotator": bool(body.get("uploaderAsAnnotator", True)),
        "invalidReasons": allowed,
        "updatedAt": db.now(),
        "updatedBy": user["id"],
    }
    _setting_put(PROJECT_CONFIG_KEY.format(pid), payload)
    db.log(user["id"], "project_config", f"project:{pid}", ",".join(allowed))
    return {"ok": True, **payload}


def _ensure_exam_paper(pid: int, user: dict) -> None:
    """项目没有试卷时生成一份通用上岗试卷，保证考试页可用（幂等）。"""
    if db.row("SELECT 1 ok FROM exam_papers WHERE project_id=? LIMIT 1", (pid,)):
        return
    questions = [
        {"q": "质检驳回任务时，必须填写的信息是？", "options": ["仅提交即可", "错误类型，必要时补充说明", "无需任何信息", "只填分数"], "answer": 1},
        {"q": "遇到超过 2 秒的静音段，正确做法是？", "options": ["直接跳过", "按规范标记静音段", "合并到上一段", "删除该时间段"], "answer": 1},
        {"q": "转写文本出现同音错别字时，应如何处理？", "options": ["保持原样", "按发音校对并修正", "删除该分段", "整单退回"], "answer": 1},
        {"q": "任务返修后重新提交前，应先做什么？", "options": ["直接提交", "核对质检意见逐项修改", "申请验收", "换一个任务"], "answer": 1},
        {"q": "交付前发现标注框边界偏差，应？", "options": ["忽略", "按规范调整边界后复检", "标记通过", "删除任务"], "answer": 1},
    ]
    ts = db.now()
    db.execute(
        "INSERT INTO exam_papers(project_id,title,pass_score,questions,created_by,created_at,updated_at)"
        " VALUES(?,?,?,?,?,?,?)",
        (pid, "标注上岗考试（自动生成）", 60, json.dumps(questions, ensure_ascii=False), user["id"], ts, ts),
    )


@router.get("/api/vendor/projects/{pid}/exam")
def vendor_exam(pid: int, user: dict = Depends(me)):
    """入职考试：返回项目试卷与我的最近一次成绩，不向前端暴露答案。"""
    _assert_project(user, pid)
    _ensure_exam_paper(pid, user)
    proj = db.row("SELECT id,name,require_exam FROM projects WHERE id=?", (pid,)) or {}
    papers = db.rows(
        "SELECT id,title,pass_score,questions FROM exam_papers WHERE project_id=? ORDER BY id DESC", (pid,)
    )
    latest = db.row(
        "SELECT r.*, p.title paper_title FROM exam_records r JOIN exam_papers p ON p.id=r.paper_id"
        " WHERE r.project_id=? AND r.user_id=? ORDER BY r.id DESC LIMIT 1",
        (pid, user["id"]),
    )
    out_papers = []
    for p in papers:
        qs = _json_load(p.get("questions"), [])
        out_papers.append({
            "id": p["id"],
            "title": p["title"],
            "passScore": p["pass_score"],
            "questions": [{"q": q.get("q", ""), "options": q.get("options") or []} for q in qs],
            "questionCount": len(qs),
        })
    passed = bool(latest and latest.get("passed"))
    return {
        "projectId": pid,
        "projectName": proj.get("name") or "",
        "requireExam": bool(proj.get("require_exam")),
        "papers": out_papers,
        "latest": {
            "score": latest.get("score") if latest else None,
            "passed": passed,
            "paperTitle": latest.get("paper_title") if latest else "",
            "createdAt": latest.get("created_at") if latest else "",
        } if latest else None,
        "needExam": bool(proj.get("require_exam")) and not passed,
    }


@router.post("/api/vendor/projects/{pid}/exam/submit")
def vendor_submit_exam(pid: int, body: dict, user: dict = Depends(me)):
    """提交试卷：按选项下标判分并写入考试记录，试卷必须属于当前项目。"""
    _assert_project(user, pid)
    paper_id = int(body.get("paperId") or body.get("paper_id") or 0)
    paper = db.row("SELECT * FROM exam_papers WHERE id=?", (paper_id,))
    if not paper or paper["project_id"] != pid:
        raise HTTPException(404, "试卷不存在")
    answers = body.get("answers") or []
    questions = _json_load(paper.get("questions"), [])
    correct = sum(1 for i, q in enumerate(questions)
                  if i < len(answers) and answers[i] == q.get("answer"))
    score = round(correct * 100 / max(1, len(questions)), 1)
    passed = 1 if score >= float(paper.get("pass_score") or 60) else 0
    db.execute(
        "INSERT INTO exam_records(paper_id,project_id,user_id,score,passed,created_at) VALUES(?,?,?,?,?,?)",
        (paper["id"], pid, user["id"], score, passed, db.now()),
    )
    db.log(user["id"], "exam_submit", f"paper:{paper['id']}", f"{score} 分 {'通过' if passed else '未通过'}")
    return {
        "ok": True,
        "score": score,
        "passed": bool(passed),
        "passScore": paper.get("pass_score") or 60,
        "correct": correct,
        "total": len(questions),
        "statusLabel": "已通过" if passed else "未通过",
    }


SCRIPT_REVIEW_PREF = "script_reviews"


@router.get("/api/vendor/script-reviews")
def vendor_script_reviews(project_id: int = 0, user: dict = Depends(me)):
    """台本评审：以规范模板作为台本来源，评审结论保存在个人偏好中。"""
    modality = ""
    if project_id:
        proj = _assert_project(user, project_id)
        modality = proj.get("modality") or ""
    if modality:
        scripts = db.rows(
            "SELECT id,name,modality,content,samples,updated_at FROM spec_templates"
            " WHERE modality=? OR modality='' ORDER BY id DESC LIMIT 200",
            (modality,),
        )
    else:
        scripts = db.rows(
            "SELECT id,name,modality,content,samples,updated_at FROM spec_templates"
            " ORDER BY id DESC LIMIT 200"
        )
    reviewed = _json_load(_setting_get_for_user(user["id"]).get(SCRIPT_REVIEW_PREF), {})
    items = []
    for s in scripts:
        rec = reviewed.get(str(s["id"])) or {}
        items.append({
            "id": s["id"],
            "name": s["name"],
            "modality": s.get("modality") or "",
            "content": s.get("content") or "",
            "samples": _json_load(s.get("samples"), []),
            "result": rec.get("result") or "",
            "comment": rec.get("comment") or "",
            "reviewedAt": rec.get("at") or "",
        })
    done = sum(1 for i in items if i["result"])
    return {
        "items": items,
        "stats": {"total": len(items), "reviewed": done, "pending": len(items) - done},
        "nextId": next((i["id"] for i in items if not i["result"]), None),
    }


@router.post("/api/vendor/script-reviews/assign")
def vendor_assign_script(project_id: int = 0, user: dict = Depends(me)):
    """领取下一篇未评审台本；全部完成后返回 null。"""
    data = vendor_script_reviews(project_id, user)
    next_id = data.get("nextId")
    item = next((i for i in data["items"] if i["id"] == next_id), None)
    if not item:
        return {"ok": True, "script": None, "message": "暂无待评审台本"}
    return {"ok": True, "script": item}


@router.post("/api/vendor/script-reviews/{sid}/decide")
def vendor_decide_script(sid: int, body: dict, user: dict = Depends(me)):
    """提交台本评审结论：approved / rejected，可附说明。"""
    if not db.row("SELECT 1 ok FROM spec_templates WHERE id=?", (sid,)):
        raise HTTPException(404, "台本不存在")
    result = body.get("result")
    if result not in ("approved", "rejected"):
        raise HTTPException(400, "评审结论必须为 approved 或 rejected")
    prefs = _setting_get_for_user(user["id"])
    reviewed = _json_load(prefs.get(SCRIPT_REVIEW_PREF), {})
    reviewed[str(sid)] = {
        "result": result,
        "comment": (body.get("comment") or "").strip(),
        "at": db.now(),
    }
    prefs[SCRIPT_REVIEW_PREF] = reviewed
    db.execute(
        "INSERT INTO user_preferences(user_id,data,updated_at) VALUES(?,?,?)"
        " ON CONFLICT(user_id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at",
        (user["id"], json.dumps(prefs, ensure_ascii=False), db.now()),
    )
    db.log(user["id"], "script_review", f"spec:{sid}", result)
    return {"ok": True, "id": sid, "result": result}


# ---------------------------------------------------------------------------
# P4：子组织转分配、部门（teams）、快捷工具、交付节点验收员
# ---------------------------------------------------------------------------

def _assign_member_team(uid: int, team_id) -> None:
    """把成员移动到部门；team_id 为空表示移出部门。"""
    if team_id in (None, "", 0, "0"):
        db.execute("UPDATE users SET team_id=NULL WHERE id=?", (uid,))
        db.execute("DELETE FROM team_members WHERE user_id=?", (uid,))
        return
    team = db.row("SELECT * FROM teams WHERE id=?", (int(team_id),))
    if not team or (team.get("status") or "active") != "active":
        raise HTTPException(400, "部门不存在或已停用")
    db.execute("UPDATE users SET team_id=? WHERE id=?", (int(team_id), uid))
    db.execute("DELETE FROM team_members WHERE user_id=?", (uid,))
    db.execute(
        "INSERT OR REPLACE INTO team_members(team_id,user_id,team_role) VALUES(?,?,?)",
        (int(team_id), uid, "leader" if team.get("leader_id") == uid else "member"),
    )

SUB_ORG_STATUS_LABEL = {"pending": "待接收", "accepted": "已接收", "revoked": "已撤销"}
QUICK_TOOL_ACTIONS = {"replace": "文本替换", "delete": "删除文本"}
QUICK_TOOL_ACTION_KEYS = {v: k for k, v in QUICK_TOOL_ACTIONS.items()}


def _allocated_hours(pid: int) -> float:
    r = db.row(
        "SELECT COALESCE(SUM(hours),0) h FROM project_sub_orgs"
        " WHERE project_id=? AND status<>'revoked'",
        (pid,),
    )
    return round(float((r or {}).get("h") or 0), 2)


def _sync_allocated_hours(pid: int) -> float:
    hours = _allocated_hours(pid)
    db.execute("UPDATE projects SET allocated_hours=? WHERE id=?", (hours, pid))
    return hours


def _sub_org_out(r: dict, project_name: str = "") -> dict:
    suffix = r.get("suffix") or ""
    return {
        "id": r["id"],
        "orgId": r["org_id"],
        "orgName": r.get("org_name") or "",
        # 兼容原型 subOrgs[].name
        "name": r.get("org_name") or "",
        "suffix": suffix,
        "projectName": f"{project_name}_{suffix}" if suffix else project_name,
        "hours": r.get("hours") or 0,
        "status": SUB_ORG_STATUS_LABEL.get(r.get("status"), r.get("status") or ""),
        "statusKey": r.get("status") or "pending",
        "createdAt": r.get("created_at"),
    }


def _sub_org_rows(pid: int, project_name: str = "") -> list[dict]:
    name = project_name
    if not name:
        p = db.row("SELECT name FROM projects WHERE id=?", (pid,))
        name = p["name"] if p else ""
    rows = db.rows(
        "SELECT * FROM project_sub_orgs WHERE project_id=? AND status<>'revoked' ORDER BY id DESC",
        (pid,),
    )
    return [_sub_org_out(r, name) for r in rows]


def _recording_summary(uid: int) -> str:
    """成员的录音累计：按音频任务时长统计（无录音任务时返回占位文案）。"""
    r = db.row(
        "SELECT COUNT(*) c, COALESCE(SUM(duration),0) s FROM tasks"
        " WHERE deleted=0 AND assignee_id=? AND media_type='audio'",
        (uid,),
    ) or {}
    if not r.get("c"):
        return "暂无录音累计"
    hours = float(r.get("s") or 0) / 3600.0
    return f"{hours:.1f} 小时（{r['c']} 条）"


def _my_org_id(user: dict) -> int:
    if user.get("org_id"):
        return int(user["org_id"])
    if auth.is_admin(user):
        r = db.row("SELECT id FROM orgs WHERE COALESCE(status,'active')='active' ORDER BY id LIMIT 1")
        return int(r["id"]) if r else 0
    return 0


def _assert_org_admin(user: dict, org_id: int) -> dict:
    org = db.row("SELECT * FROM orgs WHERE id=?", (org_id,))
    if not org:
        raise HTTPException(404, "组织不存在")
    if auth.is_admin(user):
        return org
    if int(user.get("org_id") or 0) != org_id:
        raise HTTPException(403, "无权管理该组织")
    if org.get("manager_id") == user["id"] or user["platform_role"] in ("tenant_admin", "project_manager"):
        return org
    raise HTTPException(403, "仅组织管理者可管理部门")


@router.get("/api/vendor/org/sub-orgs")
def vendor_sub_org_candidates(keyword: str = "", user: dict = Depends(me)):
    """可转分配的子组织候选：同租户下的其他组织（排除自身）。"""
    org_id = _my_org_id(user)
    conds = ["COALESCE(status,'active')='active'"]
    vals: list = []
    if org_id:
        conds.append("id<>?")
        vals.append(org_id)
    if not auth.is_admin(user):
        if not user.get("tenant_id"):
            return {"orgs": []}
        conds.append("tenant_id=?")
        vals.append(user["tenant_id"])
    if keyword:
        conds.append("(name LIKE ? OR code LIKE ?)")
        vals.extend([f"%{keyword}%"] * 2)
    items = db.rows(
        "SELECT * FROM orgs WHERE " + " AND ".join(conds) + " ORDER BY id", tuple(vals)
    )
    out = []
    for o in items:
        members = db.row(
            "SELECT COUNT(*) c FROM users WHERE org_id=? AND status='active'", (o["id"],)
        )["c"]
        manager = db.row("SELECT name FROM users WHERE id=?", (o.get("manager_id"),)) if o.get("manager_id") else None
        out.append({
            "id": o["id"],
            "code": o["code"],
            "name": o["name"],
            "manager": manager["name"] if manager else "",
            "members": members,
        })
    return {"orgs": out}


@router.get("/api/vendor/projects/{pid}/sub-orgs")
def vendor_project_sub_orgs(pid: int, user: dict = Depends(me)):
    _assert_project(user, pid)
    p = _project(pid)
    return {"subOrgs": _sub_org_rows(pid, p["name"])}


@router.post("/api/vendor/projects/{pid}/sub-orgs")
def vendor_create_sub_org(pid: int, body: dict, user: dict = Depends(me)):
    """把项目转分配给子组织：记录分配时长，并同步项目已分配时长。"""
    _assert_manager(user, pid, "仅项目管理者可转分配")
    p = _project(pid)
    org_id = int(body.get("orgId") or body.get("org_id") or 0)
    org = db.row("SELECT * FROM orgs WHERE id=?", (org_id,))
    if not org:
        raise HTTPException(400, "子组织不存在")
    if not auth.is_admin(user) and org.get("tenant_id") != user.get("tenant_id"):
        raise HTTPException(403, "不能把项目分配给其他租户的组织")
    try:
        hours = round(float(body.get("hours") or 0), 2)
    except (TypeError, ValueError):
        raise HTTPException(400, "分配时长格式不正确")
    if hours <= 0:
        raise HTTPException(400, "分配时长必须大于 0")
    target = float(p.get("target_hours") or 0)
    allocated = _allocated_hours(pid)
    if target and allocated + hours > target + 1e-6:
        raise HTTPException(400, f"超出剩余可分配时长（剩余 {round(target - allocated, 2)} 小时）")
    if db.row(
        "SELECT 1 FROM project_sub_orgs WHERE project_id=? AND org_id=? AND status<>'revoked'",
        (pid, org_id),
    ):
        raise HTTPException(400, "该子组织已分配本项目，请先撤销原分配")
    suffix = (body.get("suffix") or "").strip()
    ts = db.now()
    sid = db.execute(
        "INSERT INTO project_sub_orgs(project_id,org_id,org_name,suffix,hours,status,created_by,created_at,updated_at)"
        " VALUES(?,?,?,?,?,?,?,?,?)",
        (pid, org_id, org["name"], suffix, hours, "pending", user["id"], ts, ts),
    )
    allocated = _sync_allocated_hours(pid)
    db.log(user["id"], "project_allocate", f"project:{pid}", f"{org['name']} · {hours}h")
    row = db.row("SELECT * FROM project_sub_orgs WHERE id=?", (sid,))
    return {"ok": True, "allocatedHours": allocated, "subOrg": _sub_org_out(row, p["name"])}


@router.delete("/api/vendor/projects/{pid}/sub-orgs/{sid}")
def vendor_revoke_sub_org(pid: int, sid: int, user: dict = Depends(me)):
    _assert_manager(user, pid, "仅项目管理者可撤销分配")
    row = db.row("SELECT * FROM project_sub_orgs WHERE id=? AND project_id=?", (sid, pid))
    if not row:
        raise HTTPException(404, "分配记录不存在")
    db.execute("UPDATE project_sub_orgs SET status='revoked',updated_at=? WHERE id=?", (db.now(), sid))
    allocated = _sync_allocated_hours(pid)
    db.log(user["id"], "project_allocate_revoke", f"project:{pid}", row.get("org_name") or "")
    return {"ok": True, "allocatedHours": allocated}


# ---- 部门（teams） ---------------------------------------------------------

def _team_out(t: dict) -> dict:
    leader = db.row("SELECT name FROM users WHERE id=?", (t["leader_id"],)) if t.get("leader_id") else None
    members = db.row(
        "SELECT COUNT(*) c FROM users WHERE team_id=? AND status='active'", (t["id"],)
    )["c"]
    org = db.row("SELECT name FROM orgs WHERE id=?", (t["org_id"],))
    return {
        "id": t["id"],
        "code": t["code"],
        "name": t["name"],
        "description": t.get("description") or "",
        "leaderId": t.get("leader_id"),
        "leader": leader["name"] if leader else "",
        "members": members,
        "orgId": t["org_id"],
        "orgName": org["name"] if org else "",
        "status": "启用" if (t.get("status") or "active") == "active" else "停用",
        "statusKey": t.get("status") or "active",
        "createdAt": t.get("created_at"),
    }


def _next_team_code(org_id: int) -> str:
    import uuid
    while True:
        code = "team-" + uuid.uuid4().hex[:6]
        if not db.row("SELECT 1 FROM teams WHERE org_id=? AND code=?", (org_id, code)):
            return code


@router.get("/api/vendor/org/teams")
def vendor_teams(keyword: str = "", user: dict = Depends(me)):
    conds = ["COALESCE(t.status,'active')='active'"]
    vals: list = []
    if not auth.is_admin(user):
        org_id = _my_org_id(user)
        if not org_id:
            return {"teams": []}
        conds.append("t.org_id=?")
        vals.append(org_id)
    if keyword:
        conds.append("(t.name LIKE ? OR t.description LIKE ?)")
        vals.extend([f"%{keyword}%"] * 2)
    items = db.rows(
        "SELECT t.* FROM teams t WHERE " + " AND ".join(conds) + " ORDER BY t.id", tuple(vals)
    )
    return {"teams": [_team_out(t) for t in items]}


@router.post("/api/vendor/org/teams")
def vendor_create_team(body: dict, user: dict = Depends(me)):
    name = (body.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "部门名称不能为空")
    org_id = int(body.get("orgId") or body.get("org_id") or _my_org_id(user) or 0)
    _assert_org_admin(user, org_id)
    if db.row(
        "SELECT 1 FROM teams WHERE org_id=? AND name=? AND COALESCE(status,'active')='active'",
        (org_id, name),
    ):
        raise HTTPException(400, "同组织下已存在同名部门")
    leader_id = body.get("leaderId") or body.get("leader_id")
    ts = db.now()
    tid = db.execute(
        "INSERT INTO teams(org_id,code,name,leader_id,description,status,created_at)"
        " VALUES(?,?,?,?,?,?,?)",
        (org_id, _next_team_code(org_id), name, int(leader_id) if leader_id else None,
         (body.get("description") or "").strip(), "active", ts),
    )
    db.log(user["id"], "team_create", f"team:{tid}", name)
    return {"ok": True, "team": _team_out(db.row("SELECT * FROM teams WHERE id=?", (tid,)))}


@router.patch("/api/vendor/org/teams/{tid}")
def vendor_update_team(tid: int, body: dict, user: dict = Depends(me)):
    team = db.row("SELECT * FROM teams WHERE id=?", (tid,))
    if not team:
        raise HTTPException(404, "部门不存在")
    _assert_org_admin(user, team["org_id"])
    sets, vals = [], []
    if body.get("name"):
        name = str(body["name"]).strip()
        if db.row(
            "SELECT 1 FROM teams WHERE org_id=? AND name=? AND id<>? AND COALESCE(status,'active')='active'",
            (team["org_id"], name, tid),
        ):
            raise HTTPException(400, "同组织下已存在同名部门")
        sets.append("name=?")
        vals.append(name)
    if body.get("description") is not None:
        sets.append("description=?")
        vals.append(str(body["description"]).strip())
    leader = body.get("leaderId", body.get("leader_id"))
    if leader is not None:
        sets.append("leader_id=?")
        vals.append(int(leader) if leader else None)
    status = body.get("status")
    if status in ("active", "disabled"):
        sets.append("status=?")
        vals.append(status)
    if not sets:
        raise HTTPException(400, "没有需要更新的字段")
    vals.append(tid)
    db.execute("UPDATE teams SET " + ",".join(sets) + " WHERE id=?", tuple(vals))
    db.log(user["id"], "team_update", f"team:{tid}", ",".join(sets))
    return {"ok": True, "team": _team_out(db.row("SELECT * FROM teams WHERE id=?", (tid,)))}


@router.delete("/api/vendor/org/teams/{tid}")
def vendor_delete_team(tid: int, user: dict = Depends(me)):
    team = db.row("SELECT * FROM teams WHERE id=?", (tid,))
    if not team:
        raise HTTPException(404, "部门不存在")
    _assert_org_admin(user, team["org_id"])
    # 保留历史：部门置为停用，成员回到「未分组」
    db.execute("UPDATE teams SET status='disabled' WHERE id=?", (tid,))
    db.execute("UPDATE users SET team_id=NULL WHERE team_id=?", (tid,))
    db.execute("DELETE FROM team_members WHERE team_id=?", (tid,))
    db.log(user["id"], "team_delete", f"team:{tid}", team["name"])
    return {"ok": True}


# ---- 快捷工具 --------------------------------------------------------------

def _quick_tool_out(t: dict) -> dict:
    action = t.get("action") or "replace"
    return {
        "id": t["id"],
        "name": t["name"],
        "action": QUICK_TOOL_ACTIONS.get(action, action),
        "actionKey": action,
        "text": t.get("text") or "",
        "hotkey": t.get("hotkey") or "",
        "createdAt": t.get("created_at"),
    }


@router.get("/api/vendor/quick-tools")
def vendor_quick_tools(user: dict = Depends(me)):
    items = db.rows(
        "SELECT * FROM quick_tools WHERE user_id=? ORDER BY id DESC", (user["id"],)
    )
    return {"tools": [_quick_tool_out(t) for t in items]}


@router.post("/api/vendor/quick-tools")
def vendor_create_quick_tool(body: dict, user: dict = Depends(me)):
    name = (body.get("name") or "").strip()
    hotkey = (body.get("hotkey") or "").strip()
    if not name or not hotkey:
        raise HTTPException(400, "规则名称与快捷键不能为空")
    action = (body.get("action") or body.get("actionKey") or "replace").strip()
    action = QUICK_TOOL_ACTION_KEYS.get(action, action)
    if action not in QUICK_TOOL_ACTIONS:
        raise HTTPException(400, "动作类型仅支持 文本替换 / 删除文本")
    if db.row("SELECT 1 FROM quick_tools WHERE user_id=? AND hotkey=?", (user["id"], hotkey)):
        raise HTTPException(400, "该快捷键已存在")
    ts = db.now()
    tid = db.execute(
        "INSERT INTO quick_tools(user_id,org_id,name,action,text,hotkey,created_at,updated_at)"
        " VALUES(?,?,?,?,?,?,?,?)",
        (user["id"], user.get("org_id"), name, action, (body.get("text") or ""), hotkey, ts, ts),
    )
    db.log(user["id"], "quick_tool_create", f"tool:{tid}", name)
    return {"ok": True, "tool": _quick_tool_out(db.row("SELECT * FROM quick_tools WHERE id=?", (tid,)))}


@router.patch("/api/vendor/quick-tools/{tid}")
def vendor_update_quick_tool(tid: int, body: dict, user: dict = Depends(me)):
    tool = db.row("SELECT * FROM quick_tools WHERE id=? AND user_id=?", (tid, user["id"]))
    if not tool:
        raise HTTPException(404, "快捷工具不存在")
    sets, vals = [], []
    if body.get("name"):
        sets.append("name=?")
        vals.append(str(body["name"]).strip())
    if body.get("text") is not None:
        sets.append("text=?")
        vals.append(str(body["text"]))
    if body.get("hotkey"):
        hotkey = str(body["hotkey"]).strip()
        if db.row(
            "SELECT 1 FROM quick_tools WHERE user_id=? AND hotkey=? AND id<>?",
            (user["id"], hotkey, tid),
        ):
            raise HTTPException(400, "该快捷键已存在")
        sets.append("hotkey=?")
        vals.append(hotkey)
    action = body.get("action") or body.get("actionKey")
    if action:
        action = QUICK_TOOL_ACTION_KEYS.get(action, action)
        if action not in QUICK_TOOL_ACTIONS:
            raise HTTPException(400, "动作类型仅支持 文本替换 / 删除文本")
        sets.append("action=?")
        vals.append(action)
    if not sets:
        raise HTTPException(400, "没有需要更新的字段")
    sets.append("updated_at=?")
    vals.append(db.now())
    vals.append(tid)
    db.execute("UPDATE quick_tools SET " + ",".join(sets) + " WHERE id=?", tuple(vals))
    return {"ok": True, "tool": _quick_tool_out(db.row("SELECT * FROM quick_tools WHERE id=?", (tid,)))}


@router.delete("/api/vendor/quick-tools/{tid}")
def vendor_delete_quick_tool(tid: int, user: dict = Depends(me)):
    tool = db.row("SELECT * FROM quick_tools WHERE id=? AND user_id=?", (tid, user["id"]))
    if not tool:
        raise HTTPException(404, "快捷工具不存在")
    db.execute("DELETE FROM quick_tools WHERE id=?", (tid,))
    db.log(user["id"], "quick_tool_delete", f"tool:{tid}", tool["name"])
    return {"ok": True}


# ---- 交付节点：验收员用户关联 ----------------------------------------------

def _node_out(n: dict, batch_code: str = "") -> dict:
    acceptor = db.row("SELECT name FROM users WHERE id=?", (n["acceptor_id"],)) if n.get("acceptor_id") else None
    return {
        "id": n["id"],
        "batchId": n.get("batch_id"),
        "batchCode": batch_code or "",
        "projectId": n["project_id"],
        "name": n["name"],
        "tasks": n["task_count"],
        "hours": n["hours"],
        "accuracy": n["accuracy"],
        "cer": n["cer"],
        "status": NODE_STATUS_LABEL.get(n["status"], n["status"]),
        "statusKey": n["status"],
        "acceptorId": n.get("acceptor_id"),
        "acceptor": acceptor["name"] if acceptor else (n.get("acceptor") or ""),
        "createdAt": n["created_at"],
    }


def _set_node_acceptor(node: dict, acceptor_id) -> str:
    """把节点验收员绑定到用户；返回验收员姓名（无则空）。"""
    if acceptor_id in (None, "", 0, "0"):
        db.execute("UPDATE delivery_nodes SET acceptor_id=NULL,acceptor='' WHERE id=?", (node["id"],))
        return ""
    u = db.row("SELECT name FROM users WHERE id=?", (int(acceptor_id),))
    if not u:
        raise HTTPException(400, "验收员不存在")
    db.execute(
        "UPDATE delivery_nodes SET acceptor_id=?,acceptor=? WHERE id=?",
        (int(acceptor_id), u["name"], node["id"]),
    )
    return u["name"]


@router.patch("/api/vendor/projects/{pid}/deliveries/nodes/{nid}")
def vendor_update_node(pid: int, nid: int, body: dict, user: dict = Depends(me)):
    _assert_manager(user, pid)
    node = db.row("SELECT * FROM delivery_nodes WHERE id=? AND project_id=?", (nid, pid))
    if not node:
        raise HTTPException(404, "交付节点不存在")
    sets, vals = [], []
    if body.get("name"):
        sets.append("name=?")
        vals.append(str(body["name"]).strip())
    if body.get("tasks") is not None:
        sets.append("task_count=?")
        vals.append(int(body["tasks"]))
    if body.get("hours") is not None:
        sets.append("hours=?")
        vals.append(float(body["hours"]))
    if sets:
        vals.append(nid)
        db.execute("UPDATE delivery_nodes SET " + ",".join(sets) + " WHERE id=?", tuple(vals))
    if "acceptorId" in body or "acceptor_id" in body:
        _set_node_acceptor(node, body.get("acceptorId", body.get("acceptor_id")))
    db.log(user["id"], "delivery_node_update", f"node:{nid}", ",".join(sets) or "acceptor")
    batch = db.row("SELECT code FROM delivery_batches WHERE id=?", (node.get("batch_id"),)) if node.get("batch_id") else None
    return {"ok": True, "node": _node_out(db.row("SELECT * FROM delivery_nodes WHERE id=?", (nid,)),
                                          batch["code"] if batch else "")}


@router.get("/api/vendor/projects/{pid}/delivery-acceptors")
def vendor_delivery_acceptors(pid: int, user: dict = Depends(me)):
    """交付节点可选的验收员：项目成员中的验收员/质检员/经理，加上平台验收员。"""
    _assert_project(user, pid)
    items = db.rows(
        "SELECT u.id,u.name,u.platform_role FROM users u"
        " WHERE u.status='active' AND (u.platform_role IN ('acceptor','reviewer')"
        "   OR u.id IN (SELECT user_id FROM project_members WHERE project_id=?"
        "               AND project_role IN ('acceptor','reviewer','manager')))"
        " ORDER BY u.id",
        (pid,),
    )
    return {"acceptors": [
        {"id": u["id"], "name": u["name"],
         "roleLabel": auth.PLATFORM_ROLES.get(u["platform_role"], u["platform_role"])}
        for u in items
    ]}


# ---------------------------------------------------------------------------
# G4：组织设置 / 服务商 / 合作申请
# ---------------------------------------------------------------------------

PARTNER_STATUS_LABEL = {"pending": "待处理", "approved": "已通过", "rejected": "已拒绝"}
PARTNER_REL_LABEL = {"active": "合作中", "ended": "已解除"}


def _org_config(org_id: int) -> dict:
    row = db.row("SELECT * FROM org_configs WHERE org_id=?", (org_id,))
    if row:
        return row
    db.execute(
        "INSERT INTO org_configs(org_id,description,industry,completion_threshold,updated_at)"
        " VALUES(?,?,?,?,?)",
        (org_id, "", "", 30, db.now()),
    )
    return db.row("SELECT * FROM org_configs WHERE org_id=?", (org_id,))


def _org_ips(org_id: int) -> list[dict]:
    return [
        {"id": r["id"], "ip": r["ip"], "remark": r["remark"] or "", "createdAt": r["created_at"]}
        for r in db.rows("SELECT * FROM org_ip_whitelist WHERE org_id=? ORDER BY id DESC", (org_id,))
    ]


@router.get("/api/vendor/org/settings")
def vendor_org_settings(user: dict = Depends(me)):
    org_id = _my_org_id(user)
    org = db.row("SELECT * FROM orgs WHERE id=?", (org_id,)) if org_id else None
    if not org:
        raise HTTPException(404, "当前账号未归属组织")
    cfg = _org_config(org_id)
    return {
        "org": {
            "id": org["id"],
            "code": org["code"],
            "name": org["name"],
            "description": cfg.get("description") or "",
            "industry": cfg.get("industry") or "",
            "threshold": cfg.get("completion_threshold") or 30,
            "ips": _org_ips(org_id),
        }
    }


@router.put("/api/vendor/org/settings")
def vendor_save_org_settings(body: dict, user: dict = Depends(me)):
    org_id = _my_org_id(user)
    _assert_org_admin(user, org_id)
    org = db.row("SELECT * FROM orgs WHERE id=?", (org_id,))
    name = (body.get("name") or "").strip()
    if name and name != org["name"]:
        if db.row("SELECT 1 FROM orgs WHERE tenant_id=? AND name=? AND id<>?",
                  (org["tenant_id"], name, org_id)):
            raise HTTPException(400, "同租户下已存在同名组织")
        db.execute("UPDATE orgs SET name=? WHERE id=?", (name, org_id))
    cfg = _org_config(org_id)
    db.execute(
        "UPDATE org_configs SET description=?,industry=?,updated_at=? WHERE org_id=?",
        ((body.get("description") if body.get("description") is not None
          else cfg.get("description") or ""),
         (body.get("industry") if body.get("industry") is not None
          else cfg.get("industry") or ""),
         db.now(), org_id),
    )
    db.log(user["id"], "org_settings_save", f"org:{org_id}", name or "basic")
    return {"ok": True, "org": vendor_org_settings(user)["org"]}


@router.put("/api/vendor/org/settings/threshold")
def vendor_save_threshold(body: dict, user: dict = Depends(me)):
    org_id = _my_org_id(user)
    _assert_org_admin(user, org_id)
    try:
        threshold = int(body.get("threshold"))
    except (TypeError, ValueError):
        raise HTTPException(400, "完成率门槛必须为整数")
    if not 1 <= threshold <= 100:
        raise HTTPException(400, "完成率门槛需在 1-100 之间")
    _org_config(org_id)
    db.execute("UPDATE org_configs SET completion_threshold=?,updated_at=? WHERE org_id=?",
               (threshold, db.now(), org_id))
    db.log(user["id"], "org_threshold_save", f"org:{org_id}", str(threshold))
    return {"ok": True, "threshold": threshold}


@router.post("/api/vendor/org/ip-whitelist")
def vendor_add_ip(body: dict, user: dict = Depends(me)):
    import ipaddress
    org_id = _my_org_id(user)
    _assert_org_admin(user, org_id)
    raw = (body.get("ip") or "").strip()
    if not raw:
        raise HTTPException(400, "IP 不能为空")
    try:
        ipaddress.ip_address(raw)
    except ValueError:
        raise HTTPException(400, "IP 格式不正确")
    if db.row("SELECT 1 FROM org_ip_whitelist WHERE org_id=? AND ip=?", (org_id, raw)):
        raise HTTPException(400, "该 IP 已在白名单中")
    iid = db.execute(
        "INSERT INTO org_ip_whitelist(org_id,ip,remark,created_at) VALUES(?,?,?,?)",
        (org_id, raw, (body.get("remark") or "手动添加").strip(), db.now()),
    )
    db.log(user["id"], "org_ip_add", f"org:{org_id}", raw)
    return {"ok": True, "ip": {"id": iid, "ip": raw,
                               "remark": (body.get("remark") or "手动添加").strip(),
                               "createdAt": db.now()}}


@router.delete("/api/vendor/org/ip-whitelist/{iid}")
def vendor_delete_ip(iid: int, user: dict = Depends(me)):
    org_id = _my_org_id(user)
    _assert_org_admin(user, org_id)
    row = db.row("SELECT * FROM org_ip_whitelist WHERE id=? AND org_id=?", (iid, org_id))
    if not row:
        raise HTTPException(404, "IP 记录不存在")
    db.execute("DELETE FROM org_ip_whitelist WHERE id=?", (iid,))
    db.log(user["id"], "org_ip_delete", f"org:{org_id}", row["ip"])
    return {"ok": True}


def _partner_out(r: dict) -> dict:
    return {
        "id": r["id"],
        "partnerOrgId": r["partner_org_id"],
        "name": r.get("partner_name") or "",
        "contact": r.get("contact") or "",
        "status": PARTNER_REL_LABEL.get(r.get("status"), r.get("status") or ""),
        "statusKey": r.get("status") or "active",
        "createdAt": r.get("created_at"),
    }


@router.get("/api/vendor/partners")
def vendor_partners(user: dict = Depends(me)):
    org_id = _my_org_id(user)
    rows = db.rows(
        "SELECT * FROM partners WHERE org_id=? AND status='active' ORDER BY id DESC", (org_id,)
    )
    return {"partners": [_partner_out(r) for r in rows]}


@router.delete("/api/vendor/partners/{pid}")
def vendor_end_partner(pid: int, user: dict = Depends(me)):
    org_id = _my_org_id(user)
    _assert_org_admin(user, org_id)
    row = db.row("SELECT * FROM partners WHERE id=? AND org_id=? AND status='active'", (pid, org_id))
    if not row:
        raise HTTPException(404, "合作服务商不存在")
    db.execute("UPDATE partners SET status='ended',updated_at=? WHERE id=?", (db.now(), pid))
    db.log(user["id"], "partner_end", f"partner:{pid}", row.get("partner_name") or "")
    return {"ok": True}


def _resolve_target_org(user: dict, body: dict) -> dict:
    key = (body.get("orgCode") or body.get("org_code") or body.get("code")
           or body.get("orgName") or "").strip()
    if not key:
        raise HTTPException(400, "请填写对方的组织编码")
    org = db.row("SELECT * FROM orgs WHERE code=?", (key,)) or db.row(
        "SELECT * FROM orgs WHERE name=? AND tenant_id IS ?", (key, user.get("tenant_id"))
    )
    if not org:
        raise HTTPException(404, "未找到该组织，请确认组织编码")
    if org["id"] == _my_org_id(user):
        raise HTTPException(400, "不能向自己所在组织发起合作申请")
    if user.get("tenant_id") and org.get("tenant_id") and org["tenant_id"] != user["tenant_id"]:
        raise HTTPException(400, "跨租户合作暂不支持")
    return org


@router.post("/api/vendor/partner-requests")
def vendor_create_partner_request(body: dict, user: dict = Depends(me)):
    from_org = _my_org_id(user)
    _assert_org_admin(user, from_org)
    target = _resolve_target_org(user, body)
    if db.row("SELECT 1 FROM partner_requests WHERE from_org_id=? AND to_org_id=? AND status='pending'",
              (from_org, target["id"])):
        raise HTTPException(400, "已有待处理的申请，请等待对方审核")
    if db.row("SELECT 1 FROM partners WHERE org_id=? AND partner_org_id=? AND status='active'",
              (from_org, target["id"])):
        raise HTTPException(400, "该组织已是合作服务商")
    rid = db.execute(
        "INSERT INTO partner_requests(from_org_id,to_org_id,message,status,created_at)"
        " VALUES(?,?,?,?,?)",
        (from_org, target["id"], (body.get("message") or "").strip(), "pending", db.now()),
    )
    db.log(user["id"], "partner_request_create", f"request:{rid}", target["name"])
    return {"ok": True, "id": rid, "toOrg": target["name"]}


@router.get("/api/vendor/partner-requests")
def vendor_partner_requests(box: str = "inbox", user: dict = Depends(me)):
    org_id = _my_org_id(user)
    field = "to_org_id" if box != "mine" else "from_org_id"
    rows = db.rows(
        "SELECT r.*, f.name from_name, t.name to_name FROM partner_requests r"
        " JOIN orgs f ON f.id=r.from_org_id JOIN orgs t ON t.id=r.to_org_id"
        f" WHERE r.{field}=? ORDER BY r.id DESC",
        (org_id,),
    )
    items = [{
        "id": r["id"],
        "fromOrg": r["from_name"],
        "toOrg": r["to_name"],
        "message": r["message"] or "",
        "status": PARTNER_STATUS_LABEL.get(r["status"], r["status"]),
        "statusKey": r["status"],
        "createdAt": r["created_at"],
        "decidedAt": r.get("decided_at"),
    } for r in rows]
    return {"requests": items, "mine": box == "mine"}


@router.post("/api/vendor/partner-requests/{rid}/decide")
def vendor_decide_partner_request(rid: int, body: dict, user: dict = Depends(me)):
    req = db.row("SELECT * FROM partner_requests WHERE id=?", (rid,))
    if not req:
        raise HTTPException(404, "合作申请不存在")
    org_id = _my_org_id(user)
    if req["to_org_id"] != org_id:
        raise HTTPException(403, "只有接收方组织可以处理该申请")
    _assert_org_admin(user, org_id)
    if req["status"] != "pending":
        raise HTTPException(400, "该申请已处理")
    result = body.get("result")
    if result not in ("approved", "rejected"):
        raise HTTPException(400, "结论必须为 approved 或 rejected")
    ts = db.now()
    db.execute("UPDATE partner_requests SET status=?,decided_at=?,decided_by=? WHERE id=?",
               (result, ts, user["id"], rid))
    if result == "approved":
        other = db.row("SELECT * FROM orgs WHERE id=?", (req["from_org_id"],))
        me_org = db.row("SELECT * FROM orgs WHERE id=?", (org_id,))
        for a, b in ((org_id, req["from_org_id"]), (req["from_org_id"], org_id)):
            name = other["name"] if a == org_id else me_org["name"]
            db.execute(
                "INSERT INTO partners(org_id,partner_org_id,partner_name,contact,status,created_at,updated_at)"
                " VALUES(?,?,?,?,?,?,?)"
                " ON CONFLICT(org_id,partner_org_id) DO UPDATE SET status='active',updated_at=excluded.updated_at",
                (a, b, name, "", "active", ts, ts),
            )
    db.log(user["id"], "partner_request_decide", f"request:{rid}", result)
    return {"ok": True, "status": result, "statusLabel": PARTNER_STATUS_LABEL[result]}


# ---------------------------------------------------------------------------
# G5：我的标注 / 审核工作台 / AI 质检 / 录音上传（复用 /api/import）
# ---------------------------------------------------------------------------

ANN_STATUS_LABEL = {"draft": "标注中", "submitted": "待质检", "approved": "已通过",
                    "rejected": "已退回"}
APPEAL_STATUS_LABEL = {"pending": "申诉中", "accepted": "申诉通过",
                       "rejected": "申诉驳回", "overturned": "已改判"}


def _annotation_text(aid: int) -> str:
    segs = _segment_rows(aid)
    if segs:
        return " ".join((s.get("text") or "").strip() for s in segs if (s.get("text") or "").strip())
    ann = db.row("SELECT payload FROM annotations WHERE id=?", (aid,))
    try:
        payload = json.loads((ann or {}).get("payload") or "{}")
    except (TypeError, ValueError):
        return ""
    raw = payload.get("segments") if isinstance(payload, dict) else None
    if not isinstance(raw, list):
        return ""
    return " ".join(str(s.get("text") or "").strip() for s in raw if isinstance(s, dict))


@router.get("/api/vendor/my-annotations")
def vendor_my_annotations(project_id: int = 0, status: str = "", qc_status: str = "",
                          node: str = "", scope: str = "me", page: int = 1,
                          size: int = 20, user: dict = Depends(me)):
    """当前账号（或全组织）的标注历史；读 annotations / qc_records / appeal_records。"""
    conds = ["t.deleted=0"]
    vals: list = []
    if scope == "org" and (auth.is_admin(user) or user["platform_role"] in
                           ("tenant_admin", "project_manager")):
        if not auth.is_admin(user):
            conds.append("u.org_id=?")
            vals.append(user.get("org_id"))
    else:
        conds.append("a.user_id=?")
        vals.append(user["id"])
    if project_id:
        conds.append("t.project_id=?")
        vals.append(project_id)
    if status and status in ANN_STATUS_LABEL:
        conds.append("a.status=?")
        vals.append(status)
    if node:
        conds.append("t.qc_node=?")
        vals.append(node)
    pids = auth.visible_project_ids(user)
    if not pids:
        return {"items": [], "total": 0, "page": page, "size": size}
    conds.append("t.project_id IN (%s)" % ",".join("?" * len(pids)))
    vals.extend(pids)
    if qc_status == "none":
        conds.append("NOT EXISTS(SELECT 1 FROM qc_records q WHERE q.task_id=t.id)")
    elif qc_status in ("approved", "rejected"):
        conds.append(
            "(SELECT q.result FROM qc_records q WHERE q.task_id=t.id ORDER BY q.id DESC LIMIT 1)=?"
        )
        vals.append(qc_status)
    where = " AND ".join(conds)
    base = ("FROM annotations a JOIN tasks t ON t.id=a.task_id"
            " JOIN projects p ON p.id=t.project_id JOIN users u ON u.id=a.user_id"
            f" WHERE {where}")
    total = db.row("SELECT COUNT(*) c " + base, tuple(vals))["c"]
    page = max(1, int(page or 1))
    size = max(1, min(100, int(size or 20)))
    rows = db.rows(
        "SELECT a.id,a.task_id,a.user_id,a.status,a.version,a.updated_at,a.created_at,"
        " t.project_id, t.name task_name,t.external_id,t.media_path,t.duration,t.qc_node,t.status task_status,"
        " p.name project_name, p.lang, u.name user_name "
        + base + " ORDER BY a.updated_at DESC, a.id DESC LIMIT ? OFFSET ?",
        tuple(vals) + (size, (page - 1) * size),
    )
    items = []
    for r in rows:
        qc = db.row("SELECT result,score,created_at FROM qc_records WHERE task_id=? ORDER BY id DESC LIMIT 1",
                    (r["task_id"],))
        appeal = db.row("SELECT status FROM appeal_records WHERE task_id=? ORDER BY id DESC LIMIT 1",
                        (r["task_id"],))
        text = _annotation_text(r["id"])
        items.append({
            "id": r["id"],
            "projectId": r["project_id"],
            "taskId": r["task_id"],
            "task": r["task_name"] or f"任务 {r['task_id']}",
            "externalId": r.get("external_id") or "",
            "audio": (os.path.basename(r.get("media_path") or "") or "—"),
            "text": (text[:60] + "…") if len(text) > 60 else (text or "—"),
            "validity": "有效" if text else "无效",
            "version": r["version"] or 1,
            "duration": r.get("duration") or 0,
            "status": ANN_STATUS_LABEL.get(r["status"], r["status"]),
            "statusKey": r["status"],
            "qcStatus": ("通过" if (qc or {}).get("result") == "approved"
                         else "拒绝" if (qc or {}).get("result") == "rejected" else "未质检"),
            "qcStatusKey": ((qc or {}).get("result") or "none"),
            "qcScore": (qc or {}).get("score"),
            "node": r.get("qc_node") or "—",
            "locked": "未锁定",
            "lockedAt": "—",
            "appeal": APPEAL_STATUS_LABEL.get((appeal or {}).get("status"), "—"),
            "annotator": r.get("user_name") or "",
            "projectName": r.get("project_name") or "",
            "lang": r.get("lang") or "",
            "submittedAt": r["updated_at"],
        })
    return {"items": items, "total": total, "page": page, "size": size}


@router.get("/api/vendor/my-annotations/nodes")
def vendor_annotation_nodes(user: dict = Depends(me)):
    """筛选下拉：当前可见项目里出现过的验收节点名。"""
    pids = auth.visible_project_ids(user)
    if not pids:
        return {"nodes": []}
    rows = db.rows(
        "SELECT DISTINCT qc_node FROM tasks WHERE deleted=0 AND qc_node<>''"
        " AND project_id IN (%s) ORDER BY qc_node" % ",".join("?" * len(pids)),
        tuple(pids),
    )
    return {"nodes": [r["qc_node"] for r in rows]}


AUDIT_TABS = [
    ("all", "全部"), ("pending", "待提交"), ("submitted", "验收中"),
    ("approved", "平台验收通过"), ("rejected", "平台验收不通过"), ("appeal", "申诉中"),
    ("discarded", "已废弃"),
]


@router.get("/api/vendor/audit/workbench")
def vendor_audit_workbench(project_id: int = 0, user: dict = Depends(me)):
    """审核工作台：按批次聚合交付节点，返回卡片、Tab 计数与分组行。"""
    pids = [project_id] if project_id else auth.visible_project_ids(user)
    if project_id and project_id not in auth.visible_project_ids(user) and not auth.is_admin(user):
        raise HTTPException(403, "无权访问该项目")
    if not pids:
        return {"cards": {"batches": 0, "reviewing": 0, "approved": 0, "rejected": 0, "pendingNodes": 0},
                "tabs": [{"key": k, "label": l, "count": 0} for k, l in AUDIT_TABS],
                "groups": []}
    marks = ",".join("?" * len(pids))
    batches = db.rows(
        "SELECT b.*,p.name project_name FROM delivery_batches b"
        f" JOIN projects p ON p.id=b.project_id WHERE b.project_id IN ({marks}) ORDER BY b.id DESC",
        tuple(pids),
    )
    nodes = db.rows(
        "SELECT n.*,b.code batch_code,b.name batch_name FROM delivery_nodes n"
        " LEFT JOIN delivery_batches b ON b.id=n.batch_id"
        f" WHERE n.project_id IN ({marks}) ORDER BY n.id DESC",
        tuple(pids),
    )
    by_batch: dict[int, list] = {}
    unbatched = []
    for n in nodes:
        item = _node_out(n, n.get("batch_code") or "")
        item["projectName"] = ""
        if n.get("batch_id"):
            by_batch.setdefault(n["batch_id"], []).append(item)
        else:
            unbatched.append(item)
    groups = []
    if unbatched:
        groups.append({
            "batchId": None, "code": "", "name": "未提交（尚无批次号）",
            "status": "待提交", "statusKey": "pending", "projectName": "",
            "createdAt": "", "nodes": unbatched,
        })
    for b in batches:
        groups.append({
            "batchId": b["id"],
            "code": b["code"],
            "name": b.get("name") or b["code"],
            "status": BATCH_STATUS_LABEL.get(b["status"], b["status"]),
            "statusKey": b["status"],
            "projectName": b.get("project_name") or "",
            "createdAt": b["created_at"],
            "nodes": by_batch.get(b["id"], []),
        })
    counts = {k: 0 for k, _ in AUDIT_TABS}
    for n in nodes:
        counts["all"] += 1
        if n["status"] in counts:
            counts[n["status"]] += 1
    cards = {
        "batches": len(batches),
        "reviewing": len([b for b in batches if b["status"] == "submitted"]),
        "approved": len([b for b in batches if b["status"] == "approved"]),
        "rejected": len([b for b in batches if b["status"] == "rejected"]),
        "pendingNodes": len([n for n in nodes if n["status"] == "pending"]),
    }
    return {
        "cards": cards,
        "tabs": [{"key": k, "label": l, "count": counts.get(k, 0)} for k, l in AUDIT_TABS],
        "groups": groups,
    }


@router.post("/api/vendor/audit/submit")
def vendor_audit_submit(body: dict, user: dict = Depends(me)):
    """把选中的交付节点及其批次提交平台验收。"""
    node_ids = body.get("nodeIds") or body.get("node_ids") or []
    try:
        ids = [int(x) for x in node_ids]
    except (TypeError, ValueError):
        raise HTTPException(400, "节点参数不正确")
    if not ids:
        raise HTTPException(400, "请选择要提交的节点")
    marks = ",".join("?" * len(ids))
    nodes = db.rows(f"SELECT * FROM delivery_nodes WHERE id IN ({marks})", tuple(ids))
    if not nodes:
        raise HTTPException(404, "节点不存在")
    perms: dict[int, bool] = {}
    for n in nodes:
        pid = n["project_id"]
        if pid not in perms:
            _assert_manager(user, pid)
            perms[pid] = True
    ts = db.now()
    submitted = 0
    for n in nodes:
        if n["status"] not in ("pending",):
            continue
        db.execute("UPDATE delivery_nodes SET status='submitted' WHERE id=?", (n["id"],))
        submitted += 1
    for bid in {n["batch_id"] for n in nodes if n.get("batch_id")}:
        b = db.row("SELECT * FROM delivery_batches WHERE id=?", (bid,))
        if b and b["status"] in ("pending", "rejected"):
            db.execute("UPDATE delivery_batches SET status='submitted',updated_at=? WHERE id=?",
                       (ts, bid))
    db.log(user["id"], "audit_submit", f"nodes:{len(nodes)}", str(submitted))
    return {"ok": True, "submitted": submitted}


@router.delete("/api/vendor/projects/{pid}/deliveries/nodes/{nid}")
def vendor_delete_node(pid: int, nid: int, user: dict = Depends(me)):
    _assert_manager(user, pid)
    node = db.row("SELECT * FROM delivery_nodes WHERE id=? AND project_id=?", (nid, pid))
    if not node:
        raise HTTPException(404, "交付节点不存在")
    db.execute("DELETE FROM delivery_nodes WHERE id=?", (nid,))
    db.log(user["id"], "delivery_node_delete", f"node:{nid}", node["name"])
    return {"ok": True}


AI_ISSUE_LABELS = {
    "empty_text": "空文本段",
    "bad_time": "时间异常（结束不晚于开始）",
    "too_short": "过短句（<0.3s）",
    "overlap": "时间重叠",
    "repeat": "文本重复",
    "no_speaker": "缺少说话人",
}


def _ai_rule_issues(segs: list[dict]) -> list[dict]:
    issues: list[dict] = []
    empty = bad = short = nospeaker = 0
    overlaps = 0
    texts: dict[str, int] = {}
    for i, s in enumerate(segs):
        text = (s.get("text") or "").strip()
        try:
            start, end = float(s.get("start") or 0), float(s.get("end") or 0)
        except (TypeError, ValueError):
            start, end = 0.0, 0.0
        if not text:
            empty += 1
        if end <= start:
            bad += 1
        elif end - start < 0.3 and text:
            short += 1
        if text:
            texts[text] = texts.get(text, 0) + 1
        if not (s.get("speaker") or s.get("spk") or "").strip():
            nospeaker += 1
        if i and start < float(segs[i - 1].get("end") or 0):
            overlaps += 1
    if empty:
        issues.append({"type": "empty_text", "label": AI_ISSUE_LABELS["empty_text"], "count": empty})
    if bad:
        issues.append({"type": "bad_time", "label": AI_ISSUE_LABELS["bad_time"], "count": bad})
    if short:
        issues.append({"type": "too_short", "label": AI_ISSUE_LABELS["too_short"], "count": short})
    if overlaps:
        issues.append({"type": "overlap", "label": AI_ISSUE_LABELS["overlap"], "count": overlaps})
    repeats = {t: c for t, c in texts.items() if c >= 3 and len(t) >= 2}
    if repeats:
        issues.append({"type": "repeat", "label": AI_ISSUE_LABELS["repeat"],
                       "count": sum(repeats.values())})
    if nospeaker:
        issues.append({"type": "no_speaker", "label": AI_ISSUE_LABELS["no_speaker"], "count": nospeaker})
    return issues


def _ai_llm_issues(text: str) -> list[dict]:
    """可选的大模型复核；未配置大模型时返回空列表（规则结果仍然有效）。"""
    from . import ai_local
    if not ai_local.llm_service() or not text.strip():
        return []
    prompt = (
        "你是语音标注质检员。请检查下面的中文转写文本，找出明显的错别字、重复、漏字或语病。"
        '只输出 JSON：{"issues":[{"label":"问题描述","count":1}]}，没有问题时 issues 为空数组。\n\n'
        + text[:3000]
    )
    try:
        raw = ai_local.llm_chat([{"role": "user", "content": prompt}], temperature=0.1,
                                json_mode=True, timeout=60)
        data = json.loads(raw)
    except Exception:
        return []
    out = []
    for it in (data.get("issues") or [])[:10]:
        if not isinstance(it, dict):
            continue
        out.append({"type": "llm", "label": str(it.get("label") or "模型指出的问题")[:120],
                    "count": int(it.get("count") or 1)})
    return out


def _run_ai_validation(task: dict, user: dict, use_llm: bool = False) -> dict:
    ann = _latest_annotation(task["id"])
    if not ann:
        raise HTTPException(400, "该任务还没有标注结果")
    segs = _segment_rows(ann["id"])
    if not segs:
        try:
            payload = json.loads(ann.get("payload") or "{}")
        except (TypeError, ValueError):
            payload = {}
        segs = [s for s in (payload.get("segments") or []) if isinstance(s, dict)]
    text = _annotation_text(ann["id"])
    issues = _ai_rule_issues(segs)
    engine = "rule"
    if use_llm:
        llm_issues = _ai_llm_issues(text)
        if llm_issues:
            issues.extend(llm_issues)
            engine = "rule+llm"
        else:
            engine = "rule+llm(unavailable)" if not _llm_available() else "rule+llm"
    total = sum(i["count"] for i in issues)
    status = "passed" if total == 0 else "failed"
    judgment = "通过" if status == "passed" else "；".join(
        f"{i['label']} {i['count']} 处" for i in issues
    )
    db.execute("DELETE FROM ai_validations WHERE annotation_id=? AND user_id=?",
               (ann["id"], user["id"]))
    vid = db.execute(
        "INSERT INTO ai_validations(task_id,annotation_id,project_id,user_id,lang,status,"
        "issue_count,judgment,text,issues,engine,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        (task["id"], ann["id"], task["project_id"], user["id"],
         (db.row("SELECT lang FROM projects WHERE id=?", (task["project_id"],)) or {}).get("lang") or "普通话",
         status, total, judgment, text[:2000],
         json.dumps(issues, ensure_ascii=False), engine, db.now()),
    )
    db.log(user["id"], "ai_validate", f"task:{task['id']}", f"{status} · {total} issue")
    return db.row("SELECT * FROM ai_validations WHERE id=?", (vid,))


def _llm_available() -> bool:
    from . import ai_local
    return bool(ai_local.llm_service())


def _ai_out(r: dict) -> dict:
    try:
        issues = json.loads(r.get("issues") or "[]")
    except (TypeError, ValueError):
        issues = []
    return {
        "id": r["id"],
        "taskId": r["task_id"],
        "task": r.get("task_name") or f"任务 {r['task_id']}",
        "projectName": r.get("project_name") or "",
        "lang": r.get("lang") or "",
        "status": "通过" if r["status"] == "passed" else "不通过",
        "statusKey": r["status"],
        "issueCount": r["issue_count"],
        "judgment": r["judgment"],
        "text": r["text"],
        "issues": issues,
        "engine": r["engine"],
        "createdAt": r["created_at"],
    }


@router.post("/api/vendor/tasks/{tid}/ai-validate")
def vendor_ai_validate(tid: int, body: dict | None = None, user: dict = Depends(me)):
    task = db.row(TASK_SQL + " WHERE t.id=? AND t.deleted=0", (tid,))
    if not task:
        raise HTTPException(404, "任务不存在")
    _assert_project(user, task["project_id"])
    use_llm = bool((body or {}).get("useLlm"))
    rec = _run_ai_validation(task, user, use_llm)
    return {"ok": True, "validation": _ai_out(rec)}


@router.post("/api/vendor/ai-validate/batch")
def vendor_ai_validate_batch(project_id: int = 0, user: dict = Depends(me)):
    pids = [project_id] if project_id else auth.visible_project_ids(user)
    if not pids:
        return {"ok": True, "count": 0, "passed": 0, "failed": 0}
    marks = ",".join("?" * len(pids))
    manager = auth.is_admin(user) or user["platform_role"] in ("tenant_admin", "project_manager")
    if manager:
        tasks = db.rows(
            "SELECT t.* FROM tasks t WHERE t.deleted=0 AND t.status IN"
            " ('submitted','review','review_done','done')"
            f" AND t.project_id IN ({marks}) ORDER BY t.id DESC LIMIT 20",
            tuple(pids),
        )
    else:
        tasks = db.rows(
            "SELECT t.* FROM tasks t WHERE t.deleted=0 AND t.assignee_id=? AND t.status IN"
            " ('submitted','review','review_done','done')"
            f" AND t.project_id IN ({marks}) ORDER BY t.id DESC LIMIT 20",
            tuple([user["id"]] + pids),
        )
    passed = failed = 0
    for t in tasks:
        try:
            rec = _run_ai_validation(t, user, False)
        except HTTPException:
            continue
        if rec["status"] == "passed":
            passed += 1
        else:
            failed += 1
    return {"ok": True, "count": passed + failed, "passed": passed, "failed": failed}


@router.get("/api/vendor/ai-validations")
def vendor_ai_validations(status: str = "", project_id: int = 0, user: dict = Depends(me)):
    if auth.is_admin(user):
        conds: list[str] = ["1=1"]
        vals: list = []
    else:
        conds = ["v.user_id=?"]
        vals = [user["id"]]
    if status in ("passed", "failed"):
        conds.append("v.status=?")
        vals.append(status)
    if project_id:
        conds.append("v.project_id=?")
        vals.append(project_id)
    rows = db.rows(
        "SELECT v.*,t.name task_name,p.name project_name FROM ai_validations v"
        " LEFT JOIN tasks t ON t.id=v.task_id LEFT JOIN projects p ON p.id=v.project_id"
        " WHERE " + " AND ".join(conds) + " ORDER BY v.id DESC LIMIT 200",
        tuple(vals),
    )
    return {"items": [_ai_out(r) for r in rows]}
