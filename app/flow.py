"""任务状态机：唯一的状态流转入口。

所有接口（Web / 批量 / 开放 API v1 / 包级退回 / 仲裁）都通过这里改 tasks.status，
保证三件事：
1. 只允许表内定义的流转，源状态在同一条 UPDATE 中原子校验（并发安全）；
2. 质检 / 验收的单条、批量、API 三条路径共用同一套记录、通知、升级逻辑；
3. 送检时自动分配质检员，避免任务「已提交却没有任何人能看到」。
"""
from __future__ import annotations

import json

from fastapi import HTTPException

from . import db

# ---------------------------------------------------------------------------
# 状态定义
# ---------------------------------------------------------------------------

STATUS_LABEL = {
    "pending": "待领取",
    "annotating": "标注中",
    "submitted": "待质检",
    "review": "质检中",
    "review_done": "待验收",
    "done": "已完成",
    "appeal": "申诉中",
    "paused": "已暂停",
    "ended": "已终止",
}

# 目标状态 -> 允许的源状态
ALLOWED_FROM: dict[str, tuple[str, ...]] = {
    "annotating": ("pending", "annotating", "submitted", "review", "review_done", "appeal"),
    "submitted": ("pending", "annotating"),
    "review": ("review_done",),  # 验收驳回「仅需复检」
    "review_done": ("annotating", "submitted", "review", "appeal"),
    "done": ("review_done",),
    "appeal": ("annotating",),
    "paused": ("pending", "annotating", "submitted", "review", "review_done", "appeal"),
    "ended": ("pending", "annotating", "submitted", "review", "review_done", "appeal", "paused"),
}

ACTIVE = ("pending", "annotating", "submitted", "review", "review_done", "appeal")
EDITABLE = ("pending", "annotating")

ERROR_TYPES = ["漏标", "错标", "框选偏差", "标签错误", "属性错误", "其他"]
# 千城（拾音导入）任务的质检打回原因
QIANCHENG_QC_REASONS = ["转写错误", "标点错误", "起止时间不准", "首尾静音不符", "漏字/多字", "应判无效", "其他"]
ALL_ERROR_TYPES = ERROR_TYPES + [x for x in QIANCHENG_QC_REASONS if x not in ERROR_TYPES]


def transition(tid: int, to: str, *, frm: tuple[str, ...] | None = None, sets: dict | None = None) -> None:
    """原子流转：只有当前状态在允许集合内才更新；否则 409。"""
    allowed = frm or ALLOWED_FROM[to]
    cols = {"status": to, "updated_at": db.now(), **(sets or {})}
    assign = ",".join(f"{k}=?" for k in cols)
    marks = ",".join("?" * len(allowed))
    with db.connect() as conn:
        cur = conn.execute(
            f"UPDATE tasks SET {assign} WHERE id=? AND status IN ({marks})",
            (*cols.values(), tid, *allowed),
        )
        conn.commit()
        if cur.rowcount:
            return
        cur_row = conn.execute("SELECT status FROM tasks WHERE id=?", (tid,)).fetchone()
    now = cur_row["status"] if cur_row else "不存在"
    raise HTTPException(
        409,
        f"任务当前为「{STATUS_LABEL.get(now, now)}」，不能变更为「{STATUS_LABEL.get(to, to)}」，请刷新后重试",
    )


# ---------------------------------------------------------------------------
# 质检员自动分配
# ---------------------------------------------------------------------------

def _project_reviewers(project_id: int) -> list[int]:
    ids = [r["user_id"] for r in db.rows(
        "SELECT m.user_id FROM project_members m JOIN users u ON u.id=m.user_id"
        " WHERE m.project_id=? AND m.project_role='reviewer' AND u.status='active'", (project_id,))]
    if not ids:
        ids = [r["id"] for r in db.rows(
            "SELECT u.id FROM users u JOIN project_members m ON m.user_id=u.id"
            " WHERE m.project_id=? AND u.platform_role='reviewer' AND u.status='active'", (project_id,))]
    return ids


def ensure_reviewer(task: dict) -> int | None:
    """送检时若无质检员，分配给本项目当前待检量最少的质检员。"""
    if task.get("reviewer_id"):
        return task["reviewer_id"]
    cands = _project_reviewers(task["project_id"])
    if not cands:
        return None
    marks = ",".join("?" * len(cands))
    load = {r["reviewer_id"]: r["c"] for r in db.rows(
        f"SELECT reviewer_id, COUNT(*) c FROM tasks WHERE deleted=0 AND status IN ('submitted','review')"
        f" AND reviewer_id IN ({marks}) GROUP BY reviewer_id", tuple(cands))}
    pick = min(cands, key=lambda u: (load.get(u, 0), u))
    db.execute("UPDATE tasks SET reviewer_id=? WHERE id=? AND (reviewer_id IS NULL OR reviewer_id=0)",
               (pick, task["id"]))
    return pick


# ---------------------------------------------------------------------------
# 质检 / 验收（单条、批量、API 共用）
# ---------------------------------------------------------------------------

def clean_error_types(raw) -> list[str]:
    if not isinstance(raw, list):
        return []
    return [x for x in raw if isinstance(x, str) and x in ALL_ERROR_TYPES]


def _managers(project_id: int) -> set[int]:
    ids = {m["user_id"] for m in db.rows(
        "SELECT user_id FROM project_members WHERE project_id=? AND project_role='manager'", (project_id,))}
    owner = db.row("SELECT owner_id FROM projects WHERE id=?", (project_id,))
    if owner and owner.get("owner_id"):
        ids.add(owner["owner_id"])
    return ids


def apply_review(task: dict, ann: dict, actor_id: int, result: str, *, score: float = 0, comment: str = "",
                 error_types: list | None = None, dims: dict | None = None, item_index: int = -1,
                 policy: dict | None = None) -> dict:
    policy = policy or {}
    tid = task["id"]
    errs = clean_error_types(error_types or [])
    if result == "rejected" and policy.get("require_comment") and not comment:
        raise HTTPException(400, "该流程要求返修时填写质检意见")
    escalated = False
    if result == "approved":
        transition(tid, "review_done", frm=("submitted", "review"),
                   sets={"progress": 90, "reviewer_id": task.get("reviewer_id") or actor_id or None})
        db.execute("UPDATE annotations SET status='approved', updated_at=? WHERE id=?", (db.now(), ann["id"]))
        db.notify(task["assignee_id"], "任务质检通过", f"{task['name']} · {score} 分 · 待验收", "qc", f"#/annotate/{tid}")
    else:
        reworks = (task.get("rework_count") or 0) + 1
        limit = int(policy.get("max_rework") or 99)
        escalated = reworks > limit
        transition(tid, "annotating", frm=("submitted", "review"), sets={
            "rework_count": reworks, "progress": 0,
            "priority": "high" if escalated else (task.get("priority") or "normal"),
        })
        db.execute("UPDATE annotations SET status='rejected', updated_at=? WHERE id=?", (db.now(), ann["id"]))
        db.notify(task["assignee_id"], "任务需要返修",
                  f"{task['name']} · {comment[:60] or '请按质检意见修改'}", "rework", f"#/annotate/{tid}")
        if escalated:
            for mid in _managers(task["project_id"]) - {actor_id, task["assignee_id"]}:
                db.notify(mid, "任务返修超次升级",
                          f"{task['name']} · 已返修 {reworks} 次（上限 {limit}），请介入处理",
                          "rework", f"#/annotate/{tid}")
    db.execute(
        "INSERT INTO qc_records(task_id,annotation_id,reviewer_id,result,score,comment,dims,item_index,error_types,created_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,?)",
        (tid, ann["id"], actor_id or 0, result, score, comment, json.dumps(dims or {}, ensure_ascii=False),
         item_index, json.dumps(errs, ensure_ascii=False), db.now()),
    )
    return {"escalated": escalated, "max_rework": policy.get("max_rework")}


def apply_accept(task: dict, actor_id: int, result: str, *, score: float | None = None, comment: str = "",
                 target: str = "annotating") -> str:
    tid = task["id"]
    score = float(score if score is not None else (100 if result == "approved" else 0))
    if result == "approved":
        transition(tid, "done", sets={"progress": 100})
        db.notify(task["assignee_id"], "任务验收通过", f"{task['name']} · 已交付", "accept", f"#/annotate/{tid}")
        nxt = "done"
    else:
        nxt = "review" if target == "review" else "annotating"
        transition(tid, nxt, frm=("review_done",),
                   sets={"progress": 0, "rework_count": (task.get("rework_count") or 0) + 1})
        if nxt == "review":
            db.notify(task["reviewer_id"], "任务验收驳回 · 需复检",
                      f"{task['name']} · {comment[:60] or '请按验收意见复核'}", "rework", f"#/annotate/{tid}")
        else:
            db.notify(task["assignee_id"], "任务验收驳回",
                      f"{task['name']} · {comment[:60] or '请按验收意见整改'}", "rework", f"#/annotate/{tid}")
    db.execute(
        "INSERT INTO acceptance_records(task_id,acceptor_id,result,score,comment,created_at) VALUES(?,?,?,?,?,?)",
        (tid, actor_id or 0, result, score, comment, db.now()),
    )
    return nxt


def migrate() -> None:
    """幂等迁移：废弃的 rework 状态并回 annotating（返修以 rework_count>0 表示）。"""
    db.execute("UPDATE tasks SET status='annotating' WHERE status='rework'")
