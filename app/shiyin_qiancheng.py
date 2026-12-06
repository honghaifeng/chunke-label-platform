"""拾音语音包导入 + 千城方言交付包导出。

导入：拾音管理后台「按批次导出语音包」得到的 zip（目录见 shiyin/packages/server/src/export/batchAudio.ts）：
    {批次名}/{市拼音|省拼音}/{区县拼音}/{base}_metadata.jsonl
    {批次名}/{市拼音|省拼音}/{区县拼音}/audio/{audio_id}.wav
    {批次名}/拾音明细.csv
  每行 jsonl 建一条待标注任务（external_id = audio_id），预标注一段：起止 = 有效发声段，文字 = 转写；
  千城交付需要的目录信息（省市县拼音、方言拼音、发音人、性别年龄……）存在标注 payload 里。

导出：项目里质检通过（review_done）和已验收（done）的任务，按《千城方言数据交付格式》打包：
    source_{供应商}/{试录|正式}/ds_{YYYYMMDD}/{方言拼音}/{省}/{市}/{区县}/audio/*.wav
    …/{区县}/{base}_metadata.jsonl、{base}_dataset_info.jsonl，市、省两级 dataset_info，
    其它文件/发音人信息.xlsx（可选）
  文字和起止取标注后的最终结果（annotation_segments）。每条任务只交付一次（台账），作废后可重新导出。
"""
from __future__ import annotations

import csv
import io
import json
import os
import re
import shutil
import uuid
import wave
import zipfile
from datetime import datetime, timedelta, timezone
from typing import Any
from xml.sax.saxutils import escape

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse

from . import auth, db, flow, vendor, workbench

router = APIRouter()

EXPORT_DIR = os.path.join(db.DATA_DIR, "exports", "qiancheng")
FINAL_STATUSES = ("review_done", "done")
MIN_VOICE, MAX_VOICE = 2.0, 60.0

# 拾音的方言目录名是方言名整体转拼音（吴语 → wuyu）；zip 里没有这一项，常见方言内置，其它的导入时手填
DIALECT_PINYIN = {
    "北京官话": "beijingguanhua", "东北官话": "dongbeiguanhua", "冀鲁官话": "jiluguanhua", "胶辽官话": "jiaoliaoguanhua",
    "中原官话": "zhongyuanguanhua", "兰银官话": "lanyinguanhua", "西南官话": "xinanguanhua", "江淮官话": "jianghuaiguanhua",
    "晋语": "jinyu", "吴语": "wuyu", "徽语": "huiyu", "赣语": "ganyu", "湘语": "xiangyu", "闽语": "minyu",
    "闽南语": "minnanyu", "闽东语": "mindongyu", "莆仙话": "puxianhua", "粤语": "yueyu", "平话": "pinghua",
    "客家话": "kejiahua", "客语": "keyu", "土话": "tuhua", "官话": "guanhua",
}


def me(request: Request) -> dict:
    return auth.current_user(request)


def init_schema() -> None:
    with db.connect() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS qiancheng_exports(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              project_id INTEGER NOT NULL,
              job_id INTEGER,
              options TEXT NOT NULL DEFAULT '{}',
              status TEXT NOT NULL DEFAULT 'building',
              item_count INTEGER NOT NULL DEFAULT 0,
              voice_sec REAL NOT NULL DEFAULT 0,
              excluded TEXT NOT NULL DEFAULT '[]',
              path TEXT NOT NULL DEFAULT '',
              error TEXT NOT NULL DEFAULT '',
              created_by INTEGER,
              created_at TEXT NOT NULL,
              voided_at TEXT NOT NULL DEFAULT '',
              voided_by INTEGER
            );
            CREATE INDEX IF NOT EXISTS ix_qiancheng_exports_project ON qiancheng_exports(project_id, id);
            -- 交付台账：一条任务只能在一个有效交付包里；作废时删掉对应行
            CREATE TABLE IF NOT EXISTS qiancheng_export_items(
              export_id INTEGER NOT NULL,
              task_id INTEGER NOT NULL UNIQUE,
              project_id INTEGER NOT NULL,
              audio_id TEXT NOT NULL,
              transcript TEXT NOT NULL,
              voice_sec REAL NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS ix_qiancheng_items_export ON qiancheng_export_items(export_id);
            CREATE INDEX IF NOT EXISTS ix_qiancheng_items_project ON qiancheng_export_items(project_id);
            """
        )


def r3(x: float) -> float:
    return round(float(x) + 0.0, 3)


# ---------------------------------------------------------------------------
# 转写规范（与拾音 shared/src/text.ts lintTranscript 的 error 级规则一致）
# ---------------------------------------------------------------------------

PUNCT = "，。？！；：、"
END_OK = "。？！…”’」』）》"
FILLERS = set("嗯啊哦呃哈呀唉哎噢喔呵嘿额欸诶哼呐嘛啦呢吧")
HALF_TO_FULL = {",": "，", "?": "？", "!": "！", ";": "；", ":": "：", "(": "（", ")": "）"}
_EMOJI = re.compile("[\U0001F300-\U0001FAFF☀-➿�]")


def _latin(c: str | None) -> bool:
    return bool(c) and bool(re.match(r"[A-Za-z0-9]", c))


def _digit(c: str | None) -> bool:
    return bool(c) and c.isascii() and c.isdigit()


def lint_transcript(text: str) -> list[str]:
    """返回错误说明列表；空列表表示符合规范。"""
    if not isinstance(text, str) or not text.strip():
        return ["转写为空"]
    errs: list[str] = []
    if text != text.strip():
        errs.append("开头或结尾有空格")
    chars = list(text)
    for i, c in enumerate(chars):
        prev = chars[i - 1] if i > 0 else None
        nxt = chars[i + 1] if i + 1 < len(chars) else None
        if c == " ":
            if 0 < i < len(chars) - 1 and not (_latin(prev) and _latin(nxt)):
                errs.append("有多余空格")
        elif c == "　" or c.isspace():
            errs.append("有全角空格、换行或制表符")
        elif c in HALF_TO_FULL:
            if not (c == ":" and _digit(prev) and _digit(nxt)):
                errs.append(f"半角标点“{c}”")
        elif c == ".":
            if not (_latin(prev) and _latin(nxt)):
                errs.append("半角“.”")
        elif c in "\"'":
            errs.append("半角引号")
        elif ord(c) < 0x20 or ord(c) == 0x7F or _EMOJI.match(c):
            errs.append("有乱码、表情或控制字符")
        if c in PUNCT and nxt and nxt in PUNCT:
            errs.append(f"标点连用“{c}{nxt}”")
    if chars[-1] not in END_OK:
        errs.append("句尾缺标点")
    core = [c for c in chars if c not in PUNCT and c not in END_OK and c.strip()]
    if core and all(c in FILLERS for c in core):
        errs.append("整句只有语气词")
    seen, out = set(), []
    for e in errs:
        if e not in seen:
            seen.add(e)
            out.append(e)
    return out


# 千城首尾静音建议 100～500ms，只提示不拦截
SIL_MIN, SIL_MAX = 0.1, 0.5
# 标注员判定整条不能用的原因；质检打回千城任务时的原因
INVALID_REASONS = ["录音与文本不符", "听不清/噪音过大", "录音残缺/截断", "多人说话", "非方言/口音不对", "其他"]
QC_REASONS = flow.QIANCHENG_QC_REASONS


def merged_payload(tid: int) -> dict:
    """任务的拾音目录信息：最新标注优先，老标注页整体覆盖过 payload 时回到导入那条补齐。"""
    rows = db.rows("SELECT payload FROM annotations WHERE task_id=? ORDER BY updated_at DESC, id DESC", (tid,))
    payload = workbench._json(rows[0]["payload"], {}) if rows else {}
    if not isinstance(payload, dict):
        payload = {}
    if payload.get("source") != "shiyin":
        for a in rows[1:]:
            old = workbench._json(a["payload"], {})
            if isinstance(old, dict) and old.get("source") == "shiyin":
                payload = {**old, **{k: v for k, v in payload.items() if v not in (None, "")}, "source": "shiyin"}
                break
    return payload


def annotation_checks(payload: dict, segs: list[dict], file_sec: float) -> dict:
    """千城交付检查，规则与导出剔除一致。errors 拦提交、导出剔除；warnings 只提示。"""
    errors: list[str] = []
    warnings: list[str] = []
    if len(segs) != 1:
        errors.append(f"千城要求一条音频一段，现在有 {len(segs)} 段")
    if segs:
        seg = segs[0]
        start, end = r3(seg.get("start") or 0), r3(seg.get("end") or 0)
        voice = r3(end - start)
        if not (0 <= start < end and (not file_sec or end <= file_sec + 0.01)):
            errors.append("起止时间异常")
        elif not (MIN_VOICE <= voice <= MAX_VOICE):
            errors.append(f"有效时长 {voice}s 不在 2～60s")
        for e in lint_transcript(str(seg.get("text") or "")):
            errors.append("转写：" + e)
        if start < end:
            if not (SIL_MIN - 0.005 <= start <= SIL_MAX + 0.005):
                warnings.append(f"开头静音 {round(start * 1000)}ms，建议 100～500ms")
            if file_sec:
                tail = r3(file_sec - end)
                if not (SIL_MIN - 0.005 <= tail <= SIL_MAX + 0.005):
                    warnings.append(f"结尾静音 {round(tail * 1000)}ms，建议 100～500ms")
    if not str(payload.get("standardizedText") or "").strip():
        errors.append("缺少普通话文本")
    return {"errors": errors, "warnings": warnings}


def task_checks(task: dict, segs: list[dict]) -> dict | None:
    """非拾音任务返回 None；拾音任务返回 {mode, errors, warnings, invalid, fileSec}。"""
    payload = merged_payload(task["id"])
    if payload.get("source") != "shiyin":
        return None
    src = db.media_abspath(task.get("media_path") or "")
    file_sec = (_wav_seconds(src) if src and os.path.isfile(src) else 0.0) or float(task.get("duration") or 0)
    res = annotation_checks(payload, segs, file_sec)
    return {"mode": "qiancheng", **res, "invalid": payload.get("invalid") or None, "fileSec": r3(file_sec),
            "invalidReasons": INVALID_REASONS, "qcReasons": QC_REASONS}


# ---------------------------------------------------------------------------
# 导入拾音语音包
# ---------------------------------------------------------------------------

def _safe_name(name: str) -> bool:
    return bool(name) and not name.startswith("/") and ".." not in name.replace("\\", "/").split("/")


def _wav_seconds(path: str) -> float:
    try:
        with wave.open(path, "rb") as w:
            return w.getnframes() / float(w.getframerate() or 1)
    except Exception:  # noqa: BLE001 非标准 wav 读不出时长时交给 ffprobe
        return workbench._probe_duration(path)


def _split_base(base: str, parent: str, county_py: str) -> tuple[str, str]:
    """base = 省_市_区县 或 省_区县（直辖市）；目录是 {市|省}/{区县}。返回 (省拼音, 市拼音)。"""
    if base == f"{parent}_{county_py}":
        return parent, ""
    suffix = f"_{parent}_{county_py}"
    if base.endswith(suffix) and len(base) > len(suffix):
        return base[: -len(suffix)], parent
    raise ValueError(f"文件名 {base}_metadata.jsonl 与目录 {parent}/{county_py} 对不上")


def _speaker_of(audio_id: str, base: str) -> str:
    rest = audio_id[len(base) + 1:] if audio_id.startswith(base + "_") else audio_id
    m = re.match(r"(.+)_sample\d+$", rest)
    return m.group(1) if m else ""


def parse_shiyin_zip(zf: zipfile.ZipFile) -> tuple[list[dict], list[str]]:
    """解析拾音批次导出包，返回 (条目, 问题)。只读 jsonl 与 csv，不解压音频。"""
    names = [n for n in zf.namelist() if _safe_name(n)]
    name_set = set(names)
    csv_rows: dict[str, dict] = {}
    for n in names:
        if n.endswith("拾音明细.csv"):
            text = zf.read(n).decode("utf-8-sig", errors="replace")
            for r in csv.DictReader(io.StringIO(text)):
                if r.get("audio_id"):
                    csv_rows[r["audio_id"]] = r
    items: list[dict] = []
    problems: list[str] = []
    metas = sorted(n for n in names if n.endswith("_metadata.jsonl"))
    if not metas:
        raise HTTPException(400, "压缩包里没有 *_metadata.jsonl，请上传拾音「按批次导出语音包」生成的 zip")
    for meta in metas:
        parts = meta.split("/")
        if len(parts) < 4:
            problems.append(f"{meta}：目录层级不对，应为 批次/市/区县/文件")
            continue
        batch_name, parent, county_py = parts[-4], parts[-3], parts[-2]
        folder = "/".join(parts[:-1])
        base = parts[-1][: -len("_metadata.jsonl")]
        try:
            province_py, city_py = _split_base(base, parent, county_py)
        except ValueError as exc:
            problems.append(str(exc))
            continue
        for ln, line in enumerate(zf.read(meta).decode("utf-8-sig", errors="replace").splitlines(), 1):
            if not line.strip():
                continue
            try:
                d = json.loads(line)
                seg = (d.get("segments") or [{}])[0]
                ex = seg.get("extra_info") or {}
                audio_id = str(d["audio_id"])
                audio_rel = str(d.get("audio_path") or f"audio/{audio_id}.wav")
            except (ValueError, KeyError, TypeError, IndexError, AttributeError):
                problems.append(f"{meta} 第 {ln} 行不是合法的 JSON")
                continue
            wav = f"{folder}/{audio_rel}"
            if wav not in name_set:
                problems.append(f"{audio_id}：压缩包里缺少音频 {audio_rel}")
                continue
            c = csv_rows.get(audio_id, {})
            province = str(ex.get("省级") or "")
            city = str(ex.get("地级") or "")
            items.append({
                "batch": batch_name,
                "audio_id": audio_id,
                "wav": wav,
                "base": base,
                "province_py": province_py, "city_py": city_py, "county_py": county_py,
                "province": province,
                "city": "" if not city_py and city == province else city,
                "county": str(ex.get("区/县级") or c.get("区县") or ""),
                "dialect": str(ex.get("language") or ""),
                "area": str(ex.get("area") or ""),
                "gender": str(ex.get("gender") or c.get("性别") or ""),
                "age": ex.get("age") if ex.get("age") not in ("", None) else (int(c["年龄"]) if (c.get("年龄") or "").isdigit() else None),
                "noise": str(ex.get("噪音场景") or c.get("噪音场景") or "无"),
                "speaker": str(seg.get("speaker_id") or _speaker_of(audio_id, base) or c.get("发音人") or ""),
                "speaker_code": _speaker_of(audio_id, base),
                "start": float(seg.get("start_time") or 0),
                "end": float(seg.get("end_time") or d.get("duration") or 0),
                "raw_transcript": str(seg.get("raw_transcript") or ""),
                "transcript": str(seg.get("transcript") or ""),
                "standardized_text": str(seg.get("standardized_text") or ""),
                "worker": str(c.get("兼职姓名") or ""),
                "package": str(c.get("任务包") or ""),
                "forced": str(c.get("强制提交") or "") in ("是", "true", "1"),
                "machine_issues": str(c.get("机检问题") or ""),
            })
    return items, problems


def _dialect_py(dialect: str, override: str) -> str:
    if override:
        return override
    return DIALECT_PINYIN.get(dialect.strip(), "")


@router.post("/api/vendor/projects/{pid}/shiyin-import")
async def shiyin_import(
    pid: int,
    file: UploadFile = File(...),
    dialect_py: str = Form(""),
    batch_name: str = Form(""),
    user: dict = Depends(me),
):
    vendor._assert_manager(user, pid)
    project = db.row("SELECT * FROM projects WHERE id=?", (pid,))
    if project.get("modality") not in ("audio", "", None):
        raise HTTPException(400, "拾音语音包只能导入音频项目")
    dialect_py = (dialect_py or "").strip().lower()
    if dialect_py and not re.fullmatch(r"[a-z0-9]{1,40}", dialect_py):
        raise HTTPException(400, "方言拼音只能是小写字母和数字")
    os.makedirs(db.TMP_DIR, exist_ok=True)
    os.makedirs(db.MEDIA_DIR, exist_ok=True)
    raw = os.path.join(db.TMP_DIR, f"shiyin-{uuid.uuid4().hex}.zip")
    with open(raw, "wb") as out:
        shutil.copyfileobj(file.file, out)
    try:
        try:
            zf = zipfile.ZipFile(raw)
        except zipfile.BadZipFile:
            raise HTTPException(400, "不是有效的 zip 文件")
        with zf:
            items, problems = parse_shiyin_zip(zf)
            if not items:
                raise HTTPException(400, "没有可导入的录音：" + "；".join(problems[:5]))
            unknown = sorted({it["dialect"] for it in items if not _dialect_py(it["dialect"], dialect_py)})
            if unknown:
                raise HTTPException(400, f"不认识方言「{'、'.join(unknown)}」的拼音目录名，请在导入时填写方言拼音（如 wuyu）")
            existing = {r["external_id"] for r in db.rows(
                "SELECT external_id FROM tasks WHERE project_id=? AND deleted=0 AND external_id<>''", (pid,))}
            batch = (batch_name or "").strip() or f"拾音 · {items[0]['batch']}"
            now = db.now()
            created, skipped, hours = 0, [], 0.0
            with db.connect() as conn:
                for it in items:
                    if it["audio_id"] in existing:
                        skipped.append(it["audio_id"])
                        continue
                    existing.add(it["audio_id"])
                    local = os.path.join(db.MEDIA_DIR, f"shiyin-{uuid.uuid4().hex[:12]}-{it['audio_id']}.wav")
                    with zf.open(it["wav"]) as src, open(local, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    duration = r3(_wav_seconds(local))
                    hours += duration / 3600
                    start = r3(max(0.0, it["start"]))
                    end = r3(it["end"] if it["end"] > start else duration)
                    region = f"{it['province']}{it['city']}{it['county']}"
                    name = f"{it['county'] or it['county_py']} · {it['speaker_code'] or it['speaker']} · {it['audio_id'].rsplit('_', 1)[-1]}"
                    tid = conn.execute(
                        "INSERT INTO tasks(project_id,name,media_path,media_type,duration,status,priority,batch,source,created_at,updated_at,external_id)"
                        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                        (pid, name, local, "audio", duration, "pending", "normal", batch, "shiyin", now, now, it["audio_id"]),
                    ).lastrowid
                    payload = {
                        "segments": [{"start": start, "end": end, "text": it["transcript"], "spk": it["speaker"], "speaker": it["speaker"]}],
                        "source": "shiyin",
                        "audioId": it["audio_id"],
                        "rawTranscript": it["raw_transcript"],
                        "standardizedText": it["standardized_text"],
                        "dialect": it["dialect"],
                        "dialectPy": _dialect_py(it["dialect"], dialect_py),
                        "area": it["area"], "region": region,
                        "province": it["province"], "city": it["city"], "county": it["county"],
                        "provincePy": it["province_py"], "cityPy": it["city_py"], "countyPy": it["county_py"],
                        "speakerId": it["speaker"], "speakerCode": it["speaker_code"],
                        "gender": it["gender"], "age": it["age"], "noiseScene": it["noise"],
                        "worker": it["worker"], "package": it["package"], "forced": it["forced"], "machineIssues": it["machine_issues"],
                    }
                    aid = conn.execute(
                        "INSERT INTO annotations(task_id,user_id,payload,prelabel,status,version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
                        (tid, user["id"], json.dumps(payload, ensure_ascii=False), "{}", "draft", 1, now, now),
                    ).lastrowid
                    conn.execute(
                        'INSERT INTO annotation_segments(task_id,annotation_id,idx,"start","end",speaker,text,status,qc_note,easy,created_at,updated_at)'
                        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                        (tid, aid, 1, start, end, it["speaker"], it["transcript"], "pending", "", 0, now, now),
                    )
                    created += 1
                batch_id = None
                if created:
                    code = f"SHIYIN-IMP-{datetime.now().strftime('%Y%m%d%H%M%S')}-{uuid.uuid4().hex[:4].upper()}"
                    batch_id = conn.execute(
                        "INSERT INTO delivery_batches(project_id,code,name,task_count,hours,status,created_by,created_at,updated_at)"
                        " VALUES(?,?,?,?,?,?,?,?,?)",
                        (pid, code, batch, created, r3(hours), "pending", user["id"], now, now),
                    ).lastrowid
                    conn.execute(
                        "INSERT INTO delivery_nodes(batch_id,project_id,name,task_count,hours,status,acceptor,created_at) VALUES(?,?,?,?,?,?,?,?)",
                        (batch_id, pid, batch, created, r3(hours), "pending", "", now),
                    )
                if (project.get("lang") or "") in ("", "普通话") and items[0]["dialect"]:
                    conn.execute("UPDATE projects SET lang=? WHERE id=? AND COALESCE(lang,'') IN ('','普通话')", (items[0]["dialect"], pid))
                conn.commit()
    finally:
        try:
            os.remove(raw)
        except OSError:
            pass
    db.log(user["id"], "shiyin_import", f"project:{pid}", f"新建 {created} 条，跳过重复 {len(skipped)} 条")
    return {"ok": True, "created": created, "skipped": len(skipped), "problems": problems, "batch": batch, "deliveryBatchId": batch_id}


# ---------------------------------------------------------------------------
# 千城交付包
# ---------------------------------------------------------------------------

def _beijing_today() -> str:
    return datetime.now(timezone(timedelta(hours=8))).strftime("%Y%m%d")


def _options(body: dict) -> dict:
    supplier = str(body.get("supplier") or "").strip()
    if not re.fullmatch(r"[a-z0-9]{1,40}", supplier):
        raise HTTPException(400, "供应商名称只能是 1～40 位小写字母或数字（如 chunke）")
    phase = str(body.get("phase") or "试录")
    if phase not in ("试录", "正式"):
        raise HTTPException(400, "阶段只能是 试录 或 正式")
    ds = str(body.get("dsDate") or _beijing_today())
    if not re.fullmatch(r"\d{8}", ds):
        raise HTTPException(400, "交付日期格式为 YYYYMMDD")
    suffix = str(body.get("metaSuffix") or "")
    if suffix and not re.fullmatch(r"[A-Za-z0-9_\-]{1,20}", suffix):
        raise HTTPException(400, "metadata 文件名后缀只能用字母、数字、下划线")
    noisy = str(body.get("noisyLabel") or "有噪音").strip() or "有噪音"
    return {
        "supplier": supplier, "phase": phase, "dsDate": ds, "metaSuffix": suffix,
        "wavDialectPrefix": bool(body.get("wavDialectPrefix", False)),
        "speakerIdUpper": bool(body.get("speakerIdUpper", True)),
        "noisyLabel": noisy,
        "speakerSheet": bool(body.get("speakerSheet", True)),
    }


def _load_candidates(pid: int) -> list[dict]:
    tasks = db.rows(
        "SELECT t.* FROM tasks t WHERE t.project_id=? AND t.deleted=0 AND t.status IN ('review_done','done')"
        " AND NOT EXISTS (SELECT 1 FROM qiancheng_export_items i WHERE i.task_id=t.id) ORDER BY t.id",
        (pid,),
    )
    out = []
    for t in tasks:
        ann = vendor._latest_annotation(t["id"])
        payload = merged_payload(t["id"])
        segs = vendor._segment_rows(ann["id"]) if ann else []
        if not segs:
            segs = [{"start": s.get("start", 0), "end": s.get("end", 0), "text": s.get("text", ""), "speaker": s.get("speaker") or s.get("spk") or ""}
                    for s in payload.get("segments") or [] if isinstance(s, dict)]
        out.append({"task": t, "payload": payload, "segments": segs})
    return out


def build_plan(pid: int, o: dict) -> dict:
    """计算交付内容：入包条目、剔除原因、各级 dataset_info。不写库。"""
    delivered = {r["transcript"] for r in db.rows("SELECT transcript FROM qiancheng_export_items WHERE project_id=?", (pid,))}
    root = f"source_{o['supplier']}/{o['phase']}/ds_{o['dsDate']}"
    items: list[dict] = []
    excluded: list[dict] = []
    seen: set[str] = set()
    counties: dict[tuple, dict] = {}
    for c in _load_candidates(pid):
        t, p, segs = c["task"], c["payload"], c["segments"]
        reasons: list[str] = []
        inv = p.get("invalid")
        if isinstance(inv, dict) and inv.get("reason"):
            excluded.append({"taskId": t["id"], "label": f"{p.get('region') or t['name']} {p.get('speakerCode') or ''}",
                             "reasons": [f"标注判无效：{inv['reason']}" + (f"（{inv['note']}）" if inv.get("note") else "")]})
            continue
        need = ("audioId", "dialectPy", "provincePy", "countyPy")
        if p.get("source") != "shiyin" or any(not p.get(k) for k in need):
            reasons.append("缺少千城目录信息（只支持从拾音语音包导入的任务）")
        if len(segs) != 1:
            reasons.append(f"标注有 {len(segs)} 段，千城要求一条音频一段")
        seg = segs[0] if segs else {"start": 0, "end": 0, "text": ""}
        start, end = r3(seg.get("start") or 0), r3(seg.get("end") or 0)
        transcript = str(seg.get("text") or "")
        src = db.media_abspath(t["media_path"] or "")
        file_sec = 0.0
        if not src or not os.path.isfile(src):
            reasons.append("音频文件丢失")
        else:
            file_sec = _wav_seconds(src) or float(t.get("duration") or 0)
        voice = r3(end - start)
        if not (0 <= start < end and (not file_sec or end <= file_sec + 0.01)):
            reasons.append("起止时间异常")
        elif not (MIN_VOICE <= voice <= MAX_VOICE):
            reasons.append(f"有效时长 {voice}s 不在 2～60s")
        lint = lint_transcript(transcript)
        if lint:
            reasons.append("转写不规范：" + "、".join(lint))
        if not str(p.get("standardizedText") or "").strip():
            reasons.append("缺少普通话文本")
        if transcript in delivered:
            reasons.append("转写与已交付的录音重复")
        elif transcript in seen:
            reasons.append("转写与本包内另一条重复")
        label = f"{p.get('region') or t['name']} {p.get('speakerCode') or ''} “{transcript[:16]}”"
        if reasons:
            excluded.append({"taskId": t["id"], "label": label, "reasons": reasons})
            continue
        seen.add(transcript)
        dpy, ppy, cpy, kpy = p["dialectPy"], p["provincePy"], p.get("cityPy") or "", p["countyPy"]
        base = f"{ppy}_{cpy}_{kpy}" if cpy else f"{ppy}_{kpy}"
        county_dir = "/".join(x for x in (dpy, ppy, cpy, kpy) if x)
        file_name = f"{dpy + '_' if o['wavDialectPrefix'] else ''}{p['audioId']}.wav"
        spk = str(p.get("speakerCode") or seg.get("speaker") or "")
        spk = spk.upper() if o["speakerIdUpper"] else spk
        noise = str(p.get("noiseScene") or "无")
        line = {
            "audio_id": p["audioId"],
            "audio_path": f"audio/{file_name}",
            "duration": voice,
            "segments": [{
                "segment_id": 1,
                "start_time": start,
                "end_time": end,
                "raw_transcript": str(p.get("rawTranscript") or ""),
                "transcript": transcript,
                "speaker_id": spk,
                "standardized_text": str(p.get("standardizedText") or ""),
                "extra_info": {
                    "language": p.get("dialect") or "",
                    "gender": p.get("gender") or "",
                    "area": p.get("area") or "",
                    "age": p.get("age"),
                    "省级": p.get("province") or "",
                    "地级": p.get("city") or p.get("province") or "",
                    "区/县级": p.get("county") or "",
                    "噪音场景": "无" if noise == "无" else o["noisyLabel"],
                },
            }],
        }
        key = (dpy, ppy, cpy, kpy)
        cty = counties.setdefault(key, {"dir": county_dir, "base": base, "lines": [], "len": 0.0, "n": 0,
                                        "name": f"{p.get('province') or ''}{p.get('city') or ''}{p.get('county') or ''}", "speakers": {}})
        cty["lines"].append(json.dumps(line, ensure_ascii=False))
        cty["len"] += voice
        cty["n"] += 1
        cty["speakers"].setdefault(spk, {"区县目录": county_dir, "发音人编号": spk,
                                         "性别": {"male": "男", "female": "女"}.get(p.get("gender") or "", p.get("gender") or ""),
                                         "年龄": p.get("age") if p.get("age") is not None else "",
                                         "省级": p.get("province") or "", "地级": p.get("city") or p.get("province") or "",
                                         "区/县级": p.get("county") or ""})
        items.append({"taskId": t["id"], "audioId": p["audioId"], "src": src, "path": f"{root}/{county_dir}/audio/{file_name}",
                      "transcript": transcript, "voiceSec": voice, "county": key})

    def info(area: str, lang: str, length: float, n: int) -> str:
        return json.dumps({"area": area, "language": lang, "sample_rate": 16000, "bit": 16, "length": r3(length), "audio_number": n},
                          ensure_ascii=False) + "\n"

    texts: list[tuple[str, str]] = []
    city_agg: dict[tuple, dict] = {}
    prov_agg: dict[tuple, dict] = {}
    speakers: list[dict] = []
    summary = []
    for (dpy, ppy, cpy, kpy), cty in counties.items():
        base = cty["base"]
        texts.append((f"{root}/{cty['dir']}/{base}_metadata{o['metaSuffix']}.jsonl", "\n".join(cty["lines"]) + "\n"))
        texts.append((f"{root}/{cty['dir']}/{base}_dataset_info.jsonl", info(base, dpy, cty["len"], cty["n"])))
        if cpy:
            a = city_agg.setdefault((dpy, ppy, cpy), {"path": f"{root}/{dpy}/{ppy}/{cpy}/{ppy}_{cpy}_dataset_info.jsonl",
                                                      "area": f"{ppy}_{cpy}", "lang": dpy, "len": 0.0, "n": 0})
            a["len"] += cty["len"]
            a["n"] += cty["n"]
        a = prov_agg.setdefault((dpy, ppy), {"path": f"{root}/{dpy}/{ppy}/{ppy}_dataset_info.jsonl", "area": ppy, "lang": dpy, "len": 0.0, "n": 0})
        a["len"] += cty["len"]
        a["n"] += cty["n"]
        speakers.extend(cty["speakers"].values())
        summary.append({"name": cty["name"], "dir": cty["dir"], "audio": cty["n"], "voiceSec": r3(cty["len"]), "speakers": len(cty["speakers"])})
    for a in list(city_agg.values()) + list(prov_agg.values()):
        texts.append((a["path"], info(a["area"], a["lang"], a["len"], a["n"])))
    sample = json.loads(next(iter(counties.values()))["lines"][0]) if counties else None
    return {
        "root": root, "items": items, "texts": texts, "excluded": excluded, "counties": summary, "speakers": speakers,
        "sample": sample,
        "totals": {"audio": len(items), "voiceSec": r3(sum(i["voiceSec"] for i in items)), "excluded": len(excluded)},
    }


def _col(i: int) -> str:
    s = ""
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        s = chr(65 + r) + s
    return s


def speaker_xlsx(rows: list[dict]) -> bytes:
    """最小 xlsx（一张表，内联字符串），不依赖 openpyxl。"""
    headers = list(rows[0].keys()) if rows else ["区县目录", "发音人编号", "性别", "年龄"]
    data = [headers] + [[r.get(h, "") for h in headers] for r in rows]
    xml_rows = []
    for ri, vals in enumerate(data, 1):
        cells = []
        for ci, v in enumerate(vals):
            ref = f"{_col(ci)}{ri}"
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                cells.append(f'<c r="{ref}"><v>{v}</v></c>')
            else:
                cells.append(f'<c r="{ref}" t="inlineStr"><is><t>{escape(str(v))}</t></is></c>')
        xml_rows.append(f'<row r="{ri}">{"".join(cells)}</row>')
    sheet = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
             '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
             f'<cols><col min="1" max="{len(headers)}" width="16" customWidth="1"/></cols>'
             f'<sheetData>{"".join(xml_rows)}</sheetData></worksheet>')
    files = {
        "[Content_Types].xml": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        '</Types>',
        "_rels/.rels": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
        '</Relationships>',
        "xl/workbook.xml": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        '<sheets><sheet name="发音人信息" sheetId="1" r:id="rId1"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
        '</Relationships>',
        "xl/worksheets/sheet1.xml": sheet,
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, content in files.items():
            z.writestr(name, content)
    return buf.getvalue()


def _plan_view(plan: dict) -> dict:
    return {
        "root": plan["root"], "totals": plan["totals"], "counties": plan["counties"],
        "excluded": plan["excluded"][:200], "sample": plan["sample"],
        "files": [p for p, _ in plan["texts"]][:50],
    }


def _assert_export(user: dict, pid: int) -> None:
    vendor._assert_manager(user, pid, "仅项目管理者可导出千城交付包")


@router.post("/api/vendor/projects/{pid}/qiancheng/preview")
def qiancheng_preview(pid: int, body: dict, user: dict = Depends(me)):
    _assert_export(user, pid)
    return _plan_view(build_plan(pid, _options(body or {})))


@router.post("/api/vendor/projects/{pid}/qiancheng/exports")
def qiancheng_start(pid: int, body: dict, user: dict = Depends(me)):
    _assert_export(user, pid)
    o = _options(body or {})
    for b in db.rows("SELECT e.id, j.status job_status FROM qiancheng_exports e LEFT JOIN jobs j ON j.id=e.job_id"
                     " WHERE e.project_id=? AND e.status='building'", (pid,)):
        if b["job_status"] in ("queued", "running"):
            raise HTTPException(409, "该项目已有交付包正在生成，请稍后")
        # 服务重启等原因留下的半截记录
        db.execute("DELETE FROM qiancheng_export_items WHERE export_id=?", (b["id"],))
        db.execute("UPDATE qiancheng_exports SET status='failed',error='生成中断' WHERE id=?", (b["id"],))
    eid = db.execute(
        "INSERT INTO qiancheng_exports(project_id,options,status,created_by,created_at) VALUES(?,?,?,?,?)",
        (pid, json.dumps(o, ensure_ascii=False), "building", user["id"], db.now()),
    )
    jid = workbench._start_job("qiancheng_export", f"千城交付包 · {o['phase']} · ds_{o['dsDate']}", user,
                               {"exportId": eid, **o}, project_id=pid)
    db.execute("UPDATE qiancheng_exports SET job_id=? WHERE id=?", (jid, eid))
    db.log(user["id"], "qiancheng_export", f"project:{pid}", f"export:{eid} job:{jid}")
    return {"ok": True, "exportId": eid, "jobId": jid}


@workbench.job_handler("qiancheng_export")
def _job_qiancheng(j: dict, report) -> dict:
    payload = workbench._json(j["payload"], {})
    eid, pid = int(payload["exportId"]), int(j["project_id"])
    try:
        report(5, "检查数据")
        plan = build_plan(pid, payload)
        if not plan["items"]:
            raise RuntimeError(f"没有可交付的录音（剔除 {len(plan['excluded'])} 条），请先看预览里的剔除原因")
        # 先占台账：同一条任务被并发导出时，后到的跳过
        taken = []
        with db.connect() as conn:
            for it in plan["items"]:
                cur = conn.execute(
                    "INSERT OR IGNORE INTO qiancheng_export_items(export_id,task_id,project_id,audio_id,transcript,voice_sec) VALUES(?,?,?,?,?,?)",
                    (eid, it["taskId"], pid, it["audioId"], it["transcript"], it["voiceSec"]),
                )
                if cur.rowcount:
                    taken.append(it)
            conn.commit()
        if len(taken) != len(plan["items"]):
            raise RuntimeError("有录音正被另一个交付包占用，请重新导出")
        os.makedirs(EXPORT_DIR, exist_ok=True)
        out = os.path.join(EXPORT_DIR, f"千城交付_{payload['supplier']}_{payload['phase']}_ds{payload['dsDate']}_{eid}.zip")
        tmp = out + ".part"
        with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as z:
            n = len(taken)
            for i, it in enumerate(taken, 1):
                z.write(it["src"], it["path"], compress_type=zipfile.ZIP_STORED)
                if i % 20 == 0 or i == n:
                    report(10 + int(80 * i / n), f"打包音频 {i}/{n}")
            for path, content in plan["texts"]:
                z.writestr(path, content.encode("utf-8"))
            if payload.get("speakerSheet") and plan["speakers"]:
                z.writestr(f"{plan['root']}/其它文件/发音人信息.xlsx", speaker_xlsx(plan["speakers"]))
        os.replace(tmp, out)
        db.execute(
            "UPDATE qiancheng_exports SET status='done',item_count=?,voice_sec=?,excluded=?,path=? WHERE id=?",
            (len(taken), plan["totals"]["voiceSec"], json.dumps(plan["excluded"], ensure_ascii=False), out, eid),
        )
        return {"path": out, "exportId": eid, "count": len(taken), "voiceSec": plan["totals"]["voiceSec"], "excluded": len(plan["excluded"])}
    except Exception as exc:
        db.execute("DELETE FROM qiancheng_export_items WHERE export_id=?", (eid,))
        db.execute("UPDATE qiancheng_exports SET status='failed',error=? WHERE id=?", (str(exc)[:800], eid))
        raise


def _export_view(r: dict) -> dict:
    return {
        "id": r["id"], "jobId": r["job_id"], "status": r["status"], "options": workbench._json(r["options"], {}),
        "count": r["item_count"], "voiceSec": r["voice_sec"], "excluded": len(workbench._json(r["excluded"], [])),
        "error": r["error"], "createdAt": r["created_at"], "createdBy": r.get("creator") or "",
        "voidedAt": r["voided_at"], "downloadable": r["status"] == "done" and bool(r["path"]) and os.path.isfile(r["path"]),
    }


@router.get("/api/vendor/projects/{pid}/qiancheng/exports")
def qiancheng_list(pid: int, user: dict = Depends(me)):
    _assert_export(user, pid)
    rows = db.rows(
        "SELECT e.*, u.name creator FROM qiancheng_exports e LEFT JOIN users u ON u.id=e.created_by"
        " WHERE e.project_id=? ORDER BY e.id DESC LIMIT 100",
        (pid,),
    )
    pending = db.row(
        "SELECT COUNT(*) n FROM tasks t WHERE t.project_id=? AND t.deleted=0 AND t.status IN ('review_done','done')"
        " AND NOT EXISTS (SELECT 1 FROM qiancheng_export_items i WHERE i.task_id=t.id)",
        (pid,),
    )["n"]
    delivered = db.row("SELECT COUNT(*) n, COALESCE(SUM(voice_sec),0) s FROM qiancheng_export_items WHERE project_id=?", (pid,))
    return {"exports": [_export_view(r) for r in rows], "pending": pending,
            "delivered": delivered["n"], "deliveredVoiceSec": r3(delivered["s"])}


@router.get("/api/vendor/projects/{pid}/qiancheng/exports/{eid}/download")
def qiancheng_download(pid: int, eid: int, user: dict = Depends(me)):
    _assert_export(user, pid)
    e = db.row("SELECT * FROM qiancheng_exports WHERE id=? AND project_id=?", (eid, pid))
    if not e or e["status"] != "done" or not e["path"] or not os.path.isfile(e["path"]):
        raise HTTPException(404, "交付包不存在或已作废")
    db.log(user["id"], "qiancheng_download", f"export:{eid}")
    return FileResponse(e["path"], filename=os.path.basename(e["path"]), media_type="application/zip")


@router.post("/api/vendor/projects/{pid}/qiancheng/exports/{eid}/void")
def qiancheng_void(pid: int, eid: int, user: dict = Depends(me)):
    _assert_export(user, pid)
    e = db.row("SELECT * FROM qiancheng_exports WHERE id=? AND project_id=?", (eid, pid))
    if not e:
        raise HTTPException(404, "交付包不存在")
    if e["status"] != "done":
        raise HTTPException(400, "只有已生成的交付包可以作废")
    with db.connect() as conn:
        n = conn.execute("DELETE FROM qiancheng_export_items WHERE export_id=?", (eid,)).rowcount
        conn.execute("UPDATE qiancheng_exports SET status='voided',voided_at=?,voided_by=? WHERE id=?", (db.now(), user["id"], eid))
        conn.commit()
    if e["path"] and os.path.isfile(e["path"]):
        try:
            os.remove(e["path"])
        except OSError:
            pass
    db.log(user["id"], "qiancheng_void", f"export:{eid}", f"释放 {n} 条")
    return {"ok": True, "released": n}
