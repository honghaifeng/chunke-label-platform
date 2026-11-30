"""供应商工作台 G4/G5 接口回归（组织设置/服务商/合作申请/我的标注/审核工作台/AI 质检/录音上传）。

用法：.venv/bin/python scripts/test_vendor_g4g5.py
在 data/tmp/g4g5test.db 副本上执行，不修改 data/chunke.db。
"""
import os, shutil, sys, wave, struct, tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.chdir(ROOT)

import app.db as d

SRC = os.path.join(ROOT, "data", "chunke.db")
DST = os.path.join(ROOT, "data", "tmp", "g4g5test.db")
for suffix in ("", "-wal", "-shm"):
    if os.path.exists(DST + suffix):
        os.remove(DST + suffix)
con = d.connect(); con.execute("PRAGMA wal_checkpoint(FULL)"); con.close()
shutil.copy(SRC, DST)
d.DB_PATH = DST
d.init_db()

from fastapi.testclient import TestClient
from app.main import app

c = TestClient(app)
fails = []

def check(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + (f" :: {detail}" if (detail and not cond) else ""))
    if not cond:
        fails.append(name)

def login(u):
    r = c.post("/api/login", json={"username": u, "password": "chunke123"})
    assert r.status_code == 200, r.text[:200]

login("admin")

tables = {r["name"] for r in d.rows("SELECT name FROM sqlite_master WHERE type='table'")}
for t in ("org_configs", "org_ip_whitelist", "partners", "partner_requests", "ai_validations"):
    check(f"table {t}", t in tables)

# ---------- 组织设置 ----------
r = c.get("/api/vendor/org/settings")
check("GET org settings", r.status_code == 200 and r.json()["org"]["code"] == "hq", r.text[:300])
org = r.json()["org"]

r = c.put("/api/vendor/org/settings", json={"description": "总部交付中心（G4 回归）", "industry": "客服外包"})
check("PUT org settings", r.status_code == 200 and r.json()["org"]["industry"] == "客服外包", r.text[:300])
r = c.get("/api/vendor/org/settings")
check("org settings persisted", r.json()["org"]["description"].startswith("总部交付中心（G4"), r.text[:200])

r = c.put("/api/vendor/org/settings/threshold", json={"threshold": 45})
check("PUT threshold", r.status_code == 200 and r.json()["threshold"] == 45, r.text[:200])
r = c.put("/api/vendor/org/settings/threshold", json={"threshold": 200})
check("threshold out of range rejected", r.status_code == 400, r.text[:200])

r = c.post("/api/vendor/org/ip-whitelist", json={"ip": "10.1.2.3", "remark": "回归"})
check("POST ip", r.status_code == 200 and r.json()["ip"]["ip"] == "10.1.2.3", r.text[:300])
iid = r.json()["ip"]["id"]
r = c.post("/api/vendor/org/ip-whitelist", json={"ip": "10.1.2.3"})
check("duplicate ip rejected", r.status_code == 400, r.text[:200])
r = c.post("/api/vendor/org/ip-whitelist", json={"ip": "not-an-ip"})
check("invalid ip rejected", r.status_code == 400, r.text[:200])
r = c.delete(f"/api/vendor/org/ip-whitelist/{iid}")
check("DELETE ip", r.status_code == 200, r.text[:200])
check("ip list empty", c.get("/api/vendor/org/settings").json()["org"]["ips"] == [])

# ---------- 合作申请 / 服务商 ----------
r = c.get("/api/vendor/partners")
check("GET partners (empty)", r.status_code == 200 and r.json()["partners"] == [], r.text[:200])

r = c.post("/api/vendor/partner-requests", json={"orgCode": "east", "message": "想与贵司合作"})
check("POST partner request", r.status_code == 200 and r.json()["toOrg"] == "华东交付中心", r.text[:300])
rid = r.json()["id"]
r = c.post("/api/vendor/partner-requests", json={"orgCode": "east"})
check("duplicate pending request rejected", r.status_code == 400, r.text[:200])
r = c.post("/api/vendor/partner-requests", json={"orgCode": "hq"})
check("request to self rejected", r.status_code == 400, r.text[:200])

r = c.get("/api/vendor/partner-requests?box=mine")
check("GET my requests", r.status_code == 200 and len(r.json()["requests"]) == 1
      and r.json()["requests"][0]["statusKey"] == "pending", r.text[:300])

# 换到接收方组织管理员（华东交付中心 manager=刘笑）
login("liuxiao")
r = c.get("/api/vendor/partner-requests?box=inbox")
check("GET inbox as target org", r.status_code == 200 and len(r.json()["requests"]) == 1, r.text[:300])
r = c.post(f"/api/vendor/partner-requests/{rid}/decide", json={"result": "approved"})
check("approve partner request", r.status_code == 200 and r.json()["status"] == "approved", r.text[:300])
r = c.get("/api/vendor/partners")
check("target org sees partner", len(r.json()["partners"]) == 1 and r.json()["partners"][0]["name"] == "总部交付中心",
      r.text[:300])

login("admin")
r = c.get("/api/vendor/partners")
check("requester sees partner", len(r.json()["partners"]) == 1 and r.json()["partners"][0]["name"] == "华东交付中心",
      r.text[:300])
pid_rel = r.json()["partners"][0]["id"]
r = c.delete(f"/api/vendor/partners/{pid_rel}")
check("DELETE partner (end)", r.status_code == 200 and c.get("/api/vendor/partners").json()["partners"] == [],
      r.text[:300])

# ---------- 我的标注 ----------
login("wangmin")
r = c.get("/api/vendor/my-annotations")
check("GET my annotations", r.status_code == 200 and r.json()["total"] > 0, r.text[:300])
item = r.json()["items"][0]
for field in ("projectId", "task", "audio", "text", "validity", "version", "qcStatus", "node", "appeal", "submittedAt"):
    check(f"annotation field {field}", field in item, str(item)[:200])
check("annotation paging", r.json()["page"] == 1 and r.json()["size"] == 20)

r = c.get("/api/vendor/my-annotations?status=approved")
check("filter by status", r.status_code == 200 and all(i["statusKey"] == "approved" for i in r.json()["items"]),
      r.text[:300])
r = c.get("/api/vendor/my-annotations?qc_status=approved")
check("filter by qc status", r.status_code == 200 and all(i["qcStatusKey"] == "approved" for i in r.json()["items"]),
      r.text[:300])
r = c.get("/api/vendor/my-annotations/nodes")
check("GET annotation nodes", r.status_code == 200 and isinstance(r.json()["nodes"], list), r.text[:200])

# ---------- 审核工作台 ----------
login("admin")
projects = c.get("/api/vendor/projects").json()["projects"]
pid = projects[0]["id"]
r = c.post(f"/api/vendor/projects/{pid}/deliveries/batches",
           json={"name": "G4G5批次", "tasks": 2, "hours": 1,
                 "nodes": [{"name": "G4G5节点A", "tasks": 2, "hours": 1},
                           {"name": "G4G5节点B", "tasks": 1, "hours": 0.5}]})
check("create batch for audit", r.status_code == 200, r.text[:300])

r = c.get("/api/vendor/audit/workbench")
check("GET audit workbench", r.status_code == 200, r.text[:300])
data = r.json()
check("audit cards", data["cards"]["batches"] >= 1 and data["cards"]["pendingNodes"] >= 2, str(data["cards"]))
check("audit groups", any(g["batchId"] for g in data["groups"]), str(len(data["groups"])))
check("audit tabs", len(data["tabs"]) == 7 and data["tabs"][0]["count"] >= 2, str(data["tabs"]))
audit_nodes = [n for g in data["groups"] for n in g["nodes"] if n["name"].startswith("G4G5节点")]
check("audit node contract", all(("projectId" in n and "statusKey" in n and "accuracy" in n) for n in audit_nodes),
      str(audit_nodes)[:200])

node_ids = [n["id"] for g in data["groups"] for n in g["nodes"] if n["name"].startswith("G4G5节点")]
r = c.post("/api/vendor/audit/submit", json={"nodeIds": node_ids})
check("POST audit submit", r.status_code == 200 and r.json()["submitted"] == len(node_ids), r.text[:300])
r = c.get("/api/vendor/audit/workbench")
check("audit reviewing count", r.json()["cards"]["reviewing"] >= 1, str(r.json()["cards"]))

# ---------- AI 质检 ----------
login("wangmin")
r = c.get("/api/vendor/my-annotations?size=1")
ann = r.json()["items"][0]
r = c.post(f"/api/vendor/tasks/{ann['taskId']}/ai-validate", json={})
check("POST ai-validate", r.status_code == 200 and r.json()["validation"]["statusKey"] in ("passed", "failed"),
      r.text[:300])
rec = r.json()["validation"]
check("ai validation fields", rec["issueCount"] >= 0 and rec["judgment"] and rec["text"] is not None
      and rec["engine"], str(rec)[:300])

r = c.post("/api/vendor/ai-validate/batch")
check("POST ai-validate batch", r.status_code == 200 and r.json()["count"] >= 0, r.text[:300])

r = c.get("/api/vendor/ai-validations")
check("GET ai-validations", r.status_code == 200 and len(r.json()["items"]) >= 1, r.text[:300])
r = c.get("/api/vendor/ai-validations?status=failed")
check("ai-validations filter", r.status_code == 200
      and all(i["statusKey"] == "failed" for i in r.json()["items"]), r.text[:300])

# ---------- 录音上传（复用 /api/import） ----------
login("admin")
audio_pid = None
for p in projects:
    if p["type"] in ("audio", "长音频拉框") or p.get("modality") == "audio":
        audio_pid = p["id"]; break
if audio_pid is None:
    audio_pid = (d.row("SELECT id FROM projects WHERE modality='audio'") or {}).get("id")
wav_path = os.path.join(ROOT, "data", "tmp", "g4g5-test.wav")
with wave.open(wav_path, "wb") as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
    w.writeframes(b"\x00\x00" * 8000)
with open(wav_path, "rb") as fh:
    r = c.post("/api/import", data={"project_id": str(audio_pid), "target": "tasks", "batch": "G4G5回归"},
               files={"files": ("g4g5-test.wav", fh, "audio/wav")})
check("POST /api/import (recording upload)", r.status_code == 200 and r.json()["count"] == 1, r.text[:400])
if r.status_code == 200 and r.json().get("tasks"):
    tid = r.json()["tasks"][0]
    t = d.row("SELECT * FROM tasks WHERE id=?", (tid,))
    check("imported task is audio", t["media_type"] == "audio" and t["duration"] > 0,
          str({k: t[k] for k in ("media_type", "duration")}))
    # 清理本次导入的媒体文件与任务（副本库，保持整洁）
    if t.get("media_path") and os.path.exists(t["media_path"]):
        os.remove(t["media_path"])
    d.execute("DELETE FROM tasks WHERE id=?", (tid,))
os.remove(wav_path)

print("\nFAILED:", fails if fails else "none")
sys.exit(1 if fails else 0)
