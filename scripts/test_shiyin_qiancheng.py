"""拾音语音包导入 + 千城交付包导出 回归。

用法：.venv/bin/python scripts/test_shiyin_qiancheng.py
在 data/tmp/qctest/ 下新建空库和媒体目录跑，不碰 data/chunke.db。
"""
import io, json, os, shutil, struct, sys, time, wave, zipfile
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.chdir(ROOT)

import app.db as d

WORK = os.path.join(ROOT, "data", "tmp", "qctest")
shutil.rmtree(WORK, ignore_errors=True)
os.makedirs(WORK)
d.DB_PATH = os.path.join(WORK, "qc.db")
d.MEDIA_DIR = os.path.join(WORK, "media")
d.TMP_DIR = os.path.join(WORK, "tmp")
os.makedirs(d.MEDIA_DIR)
os.makedirs(d.TMP_DIR)
d.init_db()

from fastapi.testclient import TestClient
import app.shiyin_qiancheng as qc
qc.EXPORT_DIR = os.path.join(WORK, "exports")
from app.main import app

fails = []


def check(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + (f" :: {detail}" if (detail and not cond) else ""))
    if not cond:
        fails.append(name)


# ---- 转写规范 ----
check("lint ok", qc.lint_transcript("吃饭没得？") == [])
check("lint 英文空格 ok", qc.lint_transcript("Mary Wang来了。") == [])
check("lint 句尾", "句尾缺标点" in qc.lint_transcript("莫慌"))
check("lint 半角", any("半角" in e for e in qc.lint_transcript("好,走。")))
check("lint 语气词", "整句只有语气词" in qc.lint_transcript("嗯嗯。"))
check("lint 时间冒号 ok", qc.lint_transcript("14:30开会。") == [])


def wav_bytes(sec=3.5, rate=16000):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(struct.pack("<h", 0) * int(sec * rate))
    return buf.getvalue()


def line(base, spk, n, text, prov, city, county, lang="西南官话", start=0.4, end=2.9, gender="female", age=40, noise="无"):
    aid = f"{base}_{spk}_sample{n:03d}"
    return aid, {
        "audio_id": aid, "audio_path": f"audio/{aid}.wav", "duration": round(end - start, 3),
        "segments": [{"segment_id": 1, "start_time": start, "end_time": end, "raw_transcript": f"原文{text}",
                      "transcript": text, "speaker_id": spk.upper(), "standardized_text": f"普通话{text}",
                      "extra_info": {"language": lang, "gender": gender, "area": "湖广片", "age": age,
                                     "省级": prov, "地级": city, "区/县级": county, "噪音场景": noise}}],
        "extra_template_key": "保留",
    }


def build_zip(batch, groups):
    """groups: [(parent_dir, county_py, base, [(aid, obj)])]"""
    buf = io.BytesIO()
    csv_lines = ["audio_id,区县,任务包,句序号,兼职ID,兼职姓名,组织,发音人,性别,年龄,录音时长秒,有效时长秒,强制提交,机检问题,噪音场景,录制时间"]
    with zipfile.ZipFile(buf, "w") as z:
        for parent, county, base, lines in groups:
            folder = f"{batch}/{parent}/{county}"
            z.writestr(f"{folder}/{base}_metadata.jsonl", "\n".join(json.dumps(o, ensure_ascii=False) for _, o in lines) + "\n")
            for aid, o in lines:
                z.writestr(f"{folder}/audio/{aid}.wav", wav_bytes())
                csv_lines.append(f"{aid},{o['segments'][0]['extra_info']['区/县级']},第1包,1,2,张三,,spk001,女,40,3.5,2.5,否,,无,2026-12-01")
        z.writestr(f"{batch}/拾音明细.csv", "﻿" + "\n".join(csv_lines) + "\n")
    return buf.getvalue()


B1 = "hubei_enshi_xianfengxian"
B2 = "chongqing_yuzhongqu"
g1 = [line(B1, "spk001", 1, "吃饭没得？", "湖北省", "恩施州", "咸丰县"),
      line(B1, "spk001", 2, "莫慌", "湖北省", "恩施州", "咸丰县"),
      line(B1, "spk002", 1, "吃饭没得嘛？", "湖北省", "恩施州", "咸丰县", gender="male", age=55, noise="有噪音")]
g2 = [line(B2, "spk001", 1, "要得嘛。", "重庆市", "重庆市", "渝中区")]
ZIP1 = build_zip("春客Demo", [("enshi", "xianfengxian", B1, g1), ("chongqing", "yuzhongqu", B2, g2)])

with TestClient(app) as c:
    r = c.post("/api/login", json={"username": "admin", "password": "chunke123"})
    check("login", r.status_code == 200, r.text[:200])
    admin_id = d.row("SELECT id FROM users WHERE username='admin'")["id"]
    pid = d.execute("INSERT INTO projects(code,name,modality,owner_id,status,created_at) VALUES('QC-T','千城测试','audio',?,'active',?)", (admin_id, d.now()))
    d.execute("INSERT OR IGNORE INTO project_members(project_id,user_id,project_role) VALUES(?,?,'manager')", (pid, admin_id))
    tables = {x["name"] for x in d.rows("SELECT name FROM sqlite_master WHERE type='table'")}
    check("表 qiancheng_exports", {"qiancheng_exports", "qiancheng_export_items"} <= tables)

    # ---- 导入 ----
    up = lambda data, **form: c.post(f"/api/vendor/projects/{pid}/shiyin-import", files={"file": ("pkg.zip", data, "application/zip")}, data=form)
    r = up(b"not a zip")
    check("非 zip 400", r.status_code == 400, r.text)
    r = up(ZIP1)
    check("导入 200", r.status_code == 200, r.text[:300])
    j = r.json()
    check("导入 4 条", j.get("created") == 4 and j.get("skipped") == 0, j)
    r = up(ZIP1)
    check("重复导入全部跳过", r.json().get("created") == 0 and r.json().get("skipped") == 4, r.text)
    by_ext = {t["external_id"]: t for t in d.rows("SELECT * FROM tasks WHERE project_id=?", (pid,))}
    tasks = [by_ext.get(a) for a, _ in g1 + g2]
    check("任务 external_id", all(tasks), list(by_ext))
    check("任务时长读 wav", abs(tasks[0]["duration"] - 3.5) < 0.01, tasks[0]["duration"])
    check("媒体落盘", all(os.path.isfile(t["media_path"]) for t in tasks))
    ann = json.loads(d.row("SELECT payload FROM annotations WHERE task_id=?", (tasks[0]["id"],))["payload"])
    check("payload 目录信息", ann["dialectPy"] == "xinanguanhua" and ann["provincePy"] == "hubei" and ann["cityPy"] == "enshi"
          and ann["countyPy"] == "xianfengxian" and ann["speakerCode"] == "spk001" and ann["worker"] == "张三", ann)
    ann4 = json.loads(d.row("SELECT payload FROM annotations WHERE task_id=?", (tasks[3]["id"],))["payload"])
    check("直辖市无市级", ann4["provincePy"] == "chongqing" and ann4["cityPy"] == "" and ann4["city"] == "", ann4)
    segs = d.rows("SELECT * FROM annotation_segments WHERE task_id=?", (tasks[0]["id"],))
    check("预标注一段", len(segs) == 1 and segs[0]["start"] == 0.4 and segs[0]["end"] == 2.9 and segs[0]["text"] == "吃饭没得？", segs)
    r = c.get(f"/api/vendor/tasks/{tasks[0]['id']}/annotation")
    check("标注页参考文本", r.status_code == 200 and r.json().get("reference") == {"dialectText": "原文吃饭没得？", "standardText": "普通话吃饭没得？"}, r.text[:300])
    # 老标注页整体覆盖 payload 后，参考文本仍从更早的标注里取
    d.execute("INSERT INTO annotations(task_id,user_id,payload,prelabel,status,version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
              (tasks[3]["id"], admin_id, json.dumps({"segments": []}), "{}", "submitted", 2, d.now(), d.now()))
    ref = c.get(f"/api/vendor/tasks/{tasks[3]['id']}/annotation").json().get("reference")
    check("payload 被覆盖仍有参考文本", ref == {"dialectText": "原文要得嘛。", "standardText": "普通话要得嘛。"}, ref)
    d.execute("DELETE FROM annotations WHERE task_id=? AND status='submitted'", (tasks[3]["id"],))

    # ---- 标注页千城检查 / 提交拦截 / 标记无效 ----
    j = c.get(f"/api/vendor/tasks/{tasks[1]['id']}/annotation").json()
    ck = j.get("checks") or {}
    check("千城模式", ck.get("mode") == "qiancheng" and ck.get("invalidReasons") and ck.get("qcReasons"), ck)
    check("检查：句尾缺标点", any("句尾缺标点" in e for e in ck.get("errors", [])), ck)
    check("检查：首尾静音提示", any("结尾静音" in w for w in ck.get("warnings", [])), ck)  # 2.9→3.5 = 600ms
    r = c.post(f"/api/vendor/tasks/{tasks[1]['id']}/annotation/submit", json={})
    check("有错误不能提交", r.status_code == 400 and "句尾缺标点" in r.json()["detail"], r.text)
    r = c.put(f"/api/vendor/tasks/{tasks[1]['id']}/annotation", json={"segments": j["segments"], "invalid": {"reason": ""}})
    check("无效要选原因", r.status_code == 400, r.text)
    r = c.put(f"/api/vendor/tasks/{tasks[1]['id']}/annotation", json={"segments": j["segments"], "invalid": {"reason": "听不清/噪音过大", "note": "车声"}})
    check("标记无效", r.status_code == 200 and r.json()["checks"]["invalid"]["reason"] == "听不清/噪音过大", r.text[:300])
    r = c.put(f"/api/vendor/tasks/{tasks[1]['id']}/annotation", json={"segments": j["segments"], "invalid": None})
    check("取消无效", r.status_code == 200 and not r.json()["checks"]["invalid"], r.text[:300])
    pl = json.loads(d.row("SELECT payload FROM annotations WHERE task_id=? ORDER BY id DESC LIMIT 1", (tasks[1]["id"],))["payload"])
    check("保存不丢目录信息", pl.get("source") == "shiyin" and pl.get("audioId"), pl)
    r = c.post(f"/api/vendor/tasks/{tasks[1]['id']}/annotation/submit", json={"invalid": {"reason": "听不清/噪音过大"}})
    check("无效可直接提交", r.status_code == 200, r.text)
    st = d.row("SELECT status FROM tasks WHERE id=?", (tasks[1]["id"],))["status"]
    check("提交后待质检", st == "submitted", st)
    # 质检用千城原因打回，标注页能看到原因
    seg_id = d.row("SELECT id FROM annotation_segments WHERE task_id=? ORDER BY id DESC LIMIT 1", (tasks[1]["id"],))["id"]
    r = c.post(f"/api/vendor/tasks/{tasks[1]['id']}/qc/submit", json={"segments": [{"id": seg_id, "result": "rejected", "reason": "标点错误", "comment": "句尾要句号"}]})
    check("千城原因打回", r.status_code == 200 and r.json()["result"] == "rejected", r.text)
    j = c.get(f"/api/vendor/tasks/{tasks[1]['id']}/annotation").json()
    check("标注页退回意见", (j.get("qcNote") or {}).get("reasons") == ["标点错误"], j.get("qcNote"))
    check("段被拒+意见", j["segments"][0]["status"] == "rejected" and j["segments"][0]["qcNote"] == "句尾要句号", j["segments"])
    check("退回仍保持无效标记", (j["checks"].get("invalid") or {}).get("reason") == "听不清/噪音过大", j["checks"])
    pool = c.get(f"/api/vendor/projects/{pid}/tasks?scope=pool").json()["tasks"]
    check("任务池正序", [t["id"] for t in pool] == sorted(t["id"] for t in pool), [t["id"] for t in pool])
    # 恢复：去掉无效标记、清掉质检记录，后面的导出用例照旧
    c.put(f"/api/vendor/tasks/{tasks[1]['id']}/annotation", json={"segments": j["segments"], "invalid": None})
    check("交付批次", d.row("SELECT COUNT(*) n FROM delivery_batches WHERE project_id=?", (pid,))["n"] == 1)
    check("项目语种", d.row("SELECT lang FROM projects WHERE id=?", (pid,))["lang"] == "西南官话")

    odd = build_zip("另一批", [("enshi", "laifengxian", "hubei_enshi_laifengxian",
                                [line("hubei_enshi_laifengxian", "spk001", 1, "哪个嘛。", "湖北省", "恩施州", "来凤县", lang="土家话")])])
    r = up(odd)
    check("未知方言 400", r.status_code == 400 and "拼音" in r.json()["detail"], r.text)
    r = up(odd, dialect_py="tujiahua")
    check("手填方言拼音", r.status_code == 200 and r.json()["created"] == 1, r.text)
    d.execute("UPDATE tasks SET deleted=1 WHERE project_id=? AND external_id LIKE 'hubei_enshi_laifengxian%'", (pid,))

    # ---- 权限 ----
    other = d.row("SELECT id,username FROM users WHERE username<>'admin' AND platform_role NOT IN ('platform_admin') LIMIT 1")
    if other:
        c2 = TestClient(app)
        if c2.post("/api/login", json={"username": other["username"], "password": "chunke123"}).status_code == 200:
            check("非经理不能导出", c2.post(f"/api/vendor/projects/{pid}/qiancheng/preview", json={"supplier": "chunke"}).status_code == 403)

    # ---- 预览 ----
    opts = {"supplier": "chunke", "phase": "试录", "dsDate": "20261205"}
    r = c.post(f"/api/vendor/projects/{pid}/qiancheng/preview", json={"supplier": "Chunke!"})
    check("供应商名校验", r.status_code == 400)
    r = c.post(f"/api/vendor/projects/{pid}/qiancheng/preview", json=opts)
    check("未质检的不交付", r.status_code == 200 and r.json()["totals"]["audio"] == 0, r.text[:300])
    d.execute("UPDATE tasks SET status='review_done' WHERE project_id=? AND deleted=0", (pid,))
    d.execute("UPDATE tasks SET status='done' WHERE id=?", (tasks[3]["id"],))
    # 标注员改了时间和文字：交付用最终结果
    d.execute('UPDATE annotation_segments SET "start"=0.5, "end"=3.0, text=? WHERE task_id=?', ("吃饭没得嘛？", tasks[0]["id"]))
    r = c.post(f"/api/vendor/projects/{pid}/qiancheng/preview", json=opts)
    pv = r.json()
    check("预览 2 条入包 2 条剔除", pv["totals"]["audio"] == 2 and pv["totals"]["excluded"] == 2, pv["totals"])
    reasons = {e["taskId"]: e["reasons"] for e in pv["excluded"]}
    check("剔除：句尾缺标点", any("句尾缺标点" in x for x in reasons.get(tasks[1]["id"], [])), reasons)
    check("剔除：包内重复", any("包内" in x for x in reasons.get(tasks[2]["id"], [])), reasons)
    check("样例行字段顺序", list(pv["sample"].keys()) == ["audio_id", "audio_path", "duration", "segments"]
          and list(pv["sample"]["segments"][0]["extra_info"].keys()) == ["language", "gender", "area", "age", "省级", "地级", "区/县级", "噪音场景"], pv["sample"])


    def run_export(o):
        r = c.post(f"/api/vendor/projects/{pid}/qiancheng/exports", json=o)
        if r.status_code != 200:
            return r, None
        jid = r.json()["jobId"]
        for _ in range(100):
            job = c.get(f"/api/jobs/{jid}").json()
            if job["status"] in ("done", "failed", "canceled"):
                return r, job
            time.sleep(0.1)
        return r, job

    r, job = run_export({**opts, "wavDialectPrefix": False})
    check("导出作业完成", job and job["status"] == "done", job)
    eid = r.json()["exportId"]
    dl = c.get(f"/api/vendor/projects/{pid}/qiancheng/exports/{eid}/download")
    check("下载 200", dl.status_code == 200 and dl.content[:2] == b"PK", dl.status_code)
    z = zipfile.ZipFile(io.BytesIO(dl.content))
    names = set(z.namelist())
    root = "source_chunke/试录/ds_20261205"
    expect = {
        f"{root}/xinanguanhua/hubei/enshi/xianfengxian/audio/{g1[0][0]}.wav",
        f"{root}/xinanguanhua/hubei/enshi/xianfengxian/{B1}_metadata.jsonl",
        f"{root}/xinanguanhua/hubei/enshi/xianfengxian/{B1}_dataset_info.jsonl",
        f"{root}/xinanguanhua/hubei/enshi/hubei_enshi_dataset_info.jsonl",
        f"{root}/xinanguanhua/hubei/hubei_dataset_info.jsonl",
        f"{root}/xinanguanhua/chongqing/yuzhongqu/audio/{g2[0][0]}.wav",
        f"{root}/xinanguanhua/chongqing/yuzhongqu/{B2}_metadata.jsonl",
        f"{root}/xinanguanhua/chongqing/yuzhongqu/{B2}_dataset_info.jsonl",
        f"{root}/xinanguanhua/chongqing/chongqing_dataset_info.jsonl",
        f"{root}/其它文件/发音人信息.xlsx",
    }
    check("目录结构", expect <= names, sorted(names - expect) + ["缺"] + sorted(expect - names))
    check("直辖市没有市级 info", not any(n.endswith("chongqing_chongqing_dataset_info.jsonl") for n in names))
    meta = z.read(f"{root}/xinanguanhua/hubei/enshi/xianfengxian/{B1}_metadata.jsonl").decode()
    check("utf-8 无 BOM、结尾换行", not meta.startswith("﻿") and meta.endswith("\n") and "\r" not in meta)
    m = json.loads(meta.splitlines()[0])
    s = m["segments"][0]
    check("最终起止与时长", s["start_time"] == 0.5 and s["end_time"] == 3.0 and m["duration"] == 2.5, m)
    check("最终转写", s["transcript"] == "吃饭没得嘛？" and s["raw_transcript"] == "原文吃饭没得？" and s["standardized_text"] == "普通话吃饭没得？", s)
    check("发音人大写", s["speaker_id"] == "SPK001")
    check("extra_info", s["extra_info"] == {"language": "西南官话", "gender": "female", "area": "湖广片", "age": 40,
                                            "省级": "湖北省", "地级": "恩施州", "区/县级": "咸丰县", "噪音场景": "无"}, s["extra_info"])
    m2 = json.loads(z.read(f"{root}/xinanguanhua/chongqing/yuzhongqu/{B2}_metadata.jsonl").decode())
    check("直辖市地级=省级", m2["segments"][0]["extra_info"]["地级"] == "重庆市", m2)
    info = json.loads(z.read(f"{root}/xinanguanhua/hubei/hubei_dataset_info.jsonl"))
    check("省级 dataset_info", info == {"area": "hubei", "language": "xinanguanhua", "sample_rate": 16000, "bit": 16, "length": 2.5, "audio_number": 1}, info)
    xl = zipfile.ZipFile(io.BytesIO(z.read(f"{root}/其它文件/发音人信息.xlsx")))
    check("xlsx 可读", "SPK001" in xl.read("xl/worksheets/sheet1.xml").decode())

    lst = c.get(f"/api/vendor/projects/{pid}/qiancheng/exports").json()
    check("台账", lst["delivered"] == 2 and lst["pending"] == 2 and lst["exports"][0]["downloadable"], lst)

    r = c.post(f"/api/vendor/projects/{pid}/qiancheng/preview", json=opts)
    check("已交付不再入包", r.json()["totals"]["audio"] == 0, r.json()["totals"])
    # 修好句尾标点后可以单独再出一包；第 3 条和已交付的重复
    d.execute("UPDATE annotation_segments SET text='莫慌。' WHERE task_id=?", (tasks[1]["id"],))
    pv = c.post(f"/api/vendor/projects/{pid}/qiancheng/preview", json=opts).json()
    check("增量 1 条", pv["totals"]["audio"] == 1, pv["totals"])
    r2 = c.post(f"/api/vendor/projects/{pid}/qiancheng/preview", json=opts).json()
    check("与已交付重复被剔除", any("已交付" in x for e in r2["excluded"] if e["taskId"] == tasks[2]["id"] for x in e["reasons"]), r2["excluded"])

    # ---- 作废后可重新导出 ----
    r = c.post(f"/api/vendor/projects/{pid}/qiancheng/exports/{eid}/void")
    check("作废", r.status_code == 200 and r.json()["released"] == 2, r.text)
    check("作废后下载 404", c.get(f"/api/vendor/projects/{pid}/qiancheng/exports/{eid}/download").status_code == 404)
    pv = c.post(f"/api/vendor/projects/{pid}/qiancheng/preview", json=opts).json()
    check("作废后重新入包", pv["totals"]["audio"] == 3, pv["totals"])
    r, job = run_export({**opts, "wavDialectPrefix": True, "speakerSheet": False, "metaSuffix": "_v2", "noisyLabel": "嘈杂"})
    check("二次导出完成", job and job["status"] == "done", job)
    z = zipfile.ZipFile(io.BytesIO(c.get(f"/api/vendor/projects/{pid}/qiancheng/exports/{r.json()['exportId']}/download").content))
    names = z.namelist()
    check("wav 方言前缀", any(n.endswith(f"audio/xinanguanhua_{g1[0][0]}.wav") for n in names), names)
    check("metadata 后缀", any(n.endswith(f"{B1}_metadata_v2.jsonl") for n in names), names)
    check("不带发音人表", not any("发音人信息" in n for n in names))
    meta = z.read(next(n for n in names if n.endswith(f"{B1}_metadata_v2.jsonl"))).decode()
    check("wav 前缀写进 audio_path", f"audio/xinanguanhua_{g1[0][0]}.wav" in meta)

    # 标注判无效的不入包
    t5 = d.execute("INSERT INTO tasks(project_id,name,status,media_path,duration,deleted,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?)",
                   (pid, "无效样例", "review_done", tasks[0]["media_path"], 3.5, d.now(), d.now()))
    d.execute("INSERT INTO annotations(task_id,user_id,payload,prelabel,status,version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
              (t5, admin_id, json.dumps({**ann, "audioId": "x_inv", "invalid": {"reason": "多人说话"}}, ensure_ascii=False), "{}", "approved", 1, d.now(), d.now()))
    pv = c.post(f"/api/vendor/projects/{pid}/qiancheng/preview", json=opts).json()
    check("无效不入包", any(e["taskId"] == t5 and "标注判无效：多人说话" in e["reasons"][0] for e in pv["excluded"]), pv["excluded"])
    d.execute("UPDATE tasks SET deleted=1 WHERE id=?", (t5,))

    # 没东西可导时作业失败，台账不残留
    r, job = run_export(opts)
    check("空包失败", job and job["status"] == "failed" and "没有可交付" in (job.get("error") or ""), job)
    check("失败不占台账", d.row("SELECT COUNT(*) n FROM qiancheng_export_items WHERE export_id=?", (r.json()["exportId"],))["n"] == 0)

print()
print("ALL PASS" if not fails else f"{len(fails)} FAIL: {fails}")
sys.exit(1 if fails else 0)
