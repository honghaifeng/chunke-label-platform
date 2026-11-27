"""内置 AI 能力接口：AI 状态、点云加载、视频抽帧检测与跟踪。"""
from __future__ import annotations

import json
import os

from fastapi import APIRouter, Depends, HTTPException, Request

from . import ai_builtin, auth, db

router = APIRouter()


def me(request: Request) -> dict:
    return auth.current_user(request)


def _task(tid: int, user: dict) -> dict:
    task = db.row("SELECT * FROM tasks WHERE id=? AND deleted=0", (tid,))
    if not task:
        raise HTTPException(404, "任务不存在")
    auth.assert_task(user, task)
    return task


def _media(task: dict) -> str:
    path = db.media_abspath(task.get("media_path") or "")
    if not path or not os.path.exists(path):
        raise HTTPException(400, "该任务尚未上传媒体文件")
    return path


def _classes(task: dict) -> list[str]:
    proj = db.row("SELECT label_config FROM projects WHERE id=?", (task["project_id"],)) or {}
    try:
        labels = json.loads(proj.get("label_config") or "{}")
    except (TypeError, ValueError):
        labels = {}
    return labels.get("目标类别") or []


@router.get("/api/ai/status")
def ai_status(user: dict = Depends(me)):
    from . import ai_local
    return {"items": ai_builtin.status() + ai_local.ai_status(), "models": ai_builtin.models_status()}


@router.post("/api/ai/llm/test")
def llm_test(body: dict | None = None, user: dict = Depends(me)):
    """大模型连通性测试：发一条极短消息，返回模型回复与耗时。"""
    from . import ai_local
    import time
    ai_local.llm_reset_cache()
    svc = ai_local.llm_service()
    if not svc:
        raise HTTPException(400, "尚未配置大模型服务")
    started = time.time()
    try:
        reply = ai_local.llm_chat([{"role": "user", "content": "请只回复两个字：你好"}], temperature=0, timeout=30)
    except Exception as exc:
        raise HTTPException(502, f"连接失败：{str(exc)[:200]}")
    return {"ok": True, "model": svc["model"], "base": svc["base"], "reply": reply.strip()[:80],
            "elapsed_ms": int((time.time() - started) * 1000)}


@router.get("/api/tasks/{tid}/points")
def task_points(tid: int, max_points: int = 60000, user: dict = Depends(me)):
    """把任务媒体（.bin/.pcd/.ply/.txt）解析为点数组，供点云工作台直接加载。"""
    task = _task(tid, user)
    path = _media(task)
    try:
        res = ai_builtin.load_points(path, max_points=max(1000, min(200000, max_points)))
    except Exception as exc:  # 解析失败要给出可读原因
        raise HTTPException(400, f"点云解析失败：{str(exc)[:200]}")
    if not res.get("ok"):
        raise HTTPException(400, res.get("error") or "点云解析失败")
    res["file"] = os.path.basename(path)
    return res


@router.post("/api/tasks/{tid}/video/detect")
def video_detect(tid: int, body: dict, user: dict = Depends(me)):
    """抽取 t 秒处的一帧并用内置 YOLO 检测，返回归一化框。"""
    task = _task(tid, user)
    path = _media(task)
    t = float(body.get("t") or 0)
    res = ai_builtin.detect_video_frame(path, t, classes=_classes(task), min_conf=float(body.get("min_conf") or 0.3))
    if not res.get("ok"):
        raise HTTPException(400, res.get("error") or "检测失败")
    db.log(user["id"], "ai_video_detect", f"task:{tid}", f"t={t:.2f}s · {len(res['boxes'])} 个")
    return res


@router.post("/api/tasks/{tid}/video/track")
def video_track(tid: int, body: dict, user: dict = Depends(me)):
    """CSRT 单目标跟踪：从 t0 的框跟到 t1，返回关键帧序列。"""
    task = _task(tid, user)
    path = _media(task)
    box = body.get("box") or {}
    try:
        box = {k: float(box[k]) for k in ("x", "y", "w", "h")}
    except (KeyError, TypeError, ValueError):
        raise HTTPException(400, "box 需包含 x/y/w/h（归一化坐标）")
    t0 = float(body.get("t0") or 0)
    t1 = float(body.get("t1") or (t0 + 3))
    if t1 <= t0:
        raise HTTPException(400, "结束时间需大于开始时间")
    t1 = min(t1, t0 + 30)
    res = ai_builtin.track_box(path, box, t0, t1, fps=float(body.get("fps") or 5))
    if not res.get("ok"):
        raise HTTPException(400, res.get("error") or "跟踪失败")
    db.log(user["id"], "ai_video_track", f"task:{tid}", f"{t0:.2f}→{t1:.2f}s · {len(res['keyframes'])} 帧")
    return res
