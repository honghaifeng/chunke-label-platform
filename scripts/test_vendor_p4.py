"""供应商工作台 P4 接口回归（G1/G2/G3/G8/G9）。

用法：.venv/bin/python scripts/test_vendor_p4.py
会在 data/tmp/p4test.db 上复制正式库跑一遍，不修改 data/chunke.db。
"""
import os, shutil, sys, json
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.chdir(ROOT)

import app.db as d

SRC = os.path.join(ROOT, "data", "chunke.db")
DST = os.path.join(ROOT, "data", "tmp", "p4test.db")
for suffix in ("", "-wal", "-shm"):
    if os.path.exists(DST + suffix):
        os.remove(DST + suffix)
# 先 checkpoint 主库，保证副本完整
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

r = c.post("/api/login", json={"username": "admin", "password": "chunke123"})
check("login", r.status_code == 200, r.text[:200])

# ---- 迁移 ----
tables = {row["name"] for row in d.rows("SELECT name FROM sqlite_master WHERE type='table'")}
check("table project_sub_orgs", "project_sub_orgs" in tables)
check("table quick_tools", "quick_tools" in tables)
cols = {row["name"] for row in d.rows("PRAGMA table_info(delivery_nodes)")}
check("delivery_nodes.acceptor_id", "acceptor_id" in cols)

# ---- G1 子组织分配 ----
r = c.get("/api/vendor/org/sub-orgs")
check("GET sub-org candidates", r.status_code == 200 and len(r.json()["orgs"]) > 0, r.text[:200])
cands = r.json()["orgs"]

projects = c.get("/api/vendor/projects").json()["projects"]
pid = next(p["id"] for p in projects if p["statusKey"] == "active")
# 给测试项目一个目标时长，才能验证「超出剩余可分配时长」的拦截
d.execute("UPDATE projects SET target_hours=10 WHERE id=?", (pid,))
p0 = c.get(f"/api/vendor/projects/{pid}").json()["project"]
print("project", pid, p0["name"], "target", p0["targetHours"], "allocated", p0["allocatedHours"])

r = c.get(f"/api/vendor/projects/{pid}/sub-orgs")
check("GET allocations", r.status_code == 200 and isinstance(r.json()["subOrgs"], list), r.text[:200])

r = c.post(f"/api/vendor/projects/{pid}/sub-orgs", json={"orgId": cands[0]["id"], "suffix": "P4A", "hours": 1})
check("POST allocate", r.status_code == 200 and r.json()["subOrg"]["hours"] == 1, r.text[:300])
sid = r.json()["subOrg"]["id"]

p1 = c.get(f"/api/vendor/projects/{pid}").json()["project"]
check("allocatedHours synced", abs(p1["allocatedHours"] - 1) < 1e-6, str(p1["allocatedHours"]))
check("project.subOrgs populated", len(p1["subOrgs"]) == 1, str(p1["subOrgs"]))
check("subOrg projectName", p1["subOrgs"][0]["projectName"].endswith("_P4A"), p1["subOrgs"][0]["projectName"])

r = c.post(f"/api/vendor/projects/{pid}/sub-orgs", json={"orgId": cands[0]["id"], "suffix": "DUP", "hours": 1})
check("duplicate allocate rejected", r.status_code == 400, r.text[:200])

r = c.post(f"/api/vendor/projects/{pid}/sub-orgs", json={"orgId": cands[0]["id"], "suffix": "X", "hours": 0})
check("zero hours rejected", r.status_code == 400, r.text[:200])

if len(cands) > 1:
    r = c.post(f"/api/vendor/projects/{pid}/sub-orgs",
               json={"orgId": cands[1]["id"], "suffix": "OVER", "hours": (p0["targetHours"] or 1) + 100})
    check("over-target rejected", r.status_code == 400, r.text[:200])

r = c.delete(f"/api/vendor/projects/{pid}/sub-orgs/{sid}")
check("DELETE allocation", r.status_code == 200 and abs(r.json()["allocatedHours"]) < 1e-6, r.text[:200])
p2 = c.get(f"/api/vendor/projects/{pid}").json()["project"]
check("allocatedHours revoked", abs(p2["allocatedHours"]) < 1e-6 and not p2["subOrgs"], json.dumps(p2, ensure_ascii=False)[:300])

# ---- G2 部门 ----
r = c.get("/api/vendor/org/teams")
check("GET teams", r.status_code == 200 and len(r.json()["teams"]) > 0, r.text[:200])
teams = r.json()["teams"]

r = c.post("/api/vendor/org/teams", json={"name": "P4测试部门", "description": "P4 回归"})
check("POST team", r.status_code == 200 and r.json()["team"]["name"] == "P4测试部门", r.text[:300])
tid = r.json()["team"]["id"]

r = c.post("/api/vendor/org/teams", json={"name": "P4测试部门"})
check("duplicate team rejected", r.status_code == 400, r.text[:200])

r = c.patch(f"/api/vendor/org/teams/{tid}", json={"name": "P4测试部门-改", "leaderId": 6})
check("PATCH team", r.status_code == 200 and r.json()["team"]["name"] == "P4测试部门-改"
      and r.json()["team"]["leader"] == "周岚", r.text[:300])

# 成员移入/移出部门
members = c.get("/api/vendor/org/members").json()["members"]
target = next(m for m in members if m["role"] == "annotator")
r = c.patch(f"/api/vendor/org/members/{target['id']}", json={"teamId": tid})
check("member move into team", r.status_code == 200, r.text[:200])
m2 = [m for m in c.get("/api/vendor/org/members").json()["members"] if m["id"] == target["id"]][0]
check("member dept updated", m2["dept"] == "P4测试部门-改", m2["dept"])

r = c.patch(f"/api/vendor/org/members/{target['id']}", json={"teamId": None})
check("member move out", r.status_code == 200, r.text[:200])
m3 = [m for m in c.get("/api/vendor/org/members").json()["members"] if m["id"] == target["id"]][0]
check("member dept cleared", m3["dept"] == "", m3["dept"])

r = c.delete(f"/api/vendor/org/teams/{tid}")
check("DELETE team", r.status_code == 200, r.text[:200])
check("team disabled in list", all(t["id"] != tid for t in c.get("/api/vendor/org/teams").json()["teams"]))

# ---- G3 快捷工具 ----
r = c.get("/api/vendor/quick-tools")
check("GET quick-tools", r.status_code == 200 and r.json()["tools"] == [], r.text[:200])
r = c.post("/api/vendor/quick-tools", json={"name": "替换嗯", "action": "文本替换", "text": "嗯→", "hotkey": "Ctrl+1"})
check("POST quick-tool", r.status_code == 200 and r.json()["tool"]["action"] == "文本替换", r.text[:300])
qid = r.json()["tool"]["id"]
r = c.post("/api/vendor/quick-tools", json={"name": "重复", "action": "delete", "text": "", "hotkey": "Ctrl+1"})
check("duplicate hotkey rejected", r.status_code == 400, r.text[:200])
r = c.patch(f"/api/vendor/quick-tools/{qid}", json={"name": "替换嗯嗯", "action": "delete"})
check("PATCH quick-tool", r.status_code == 200 and r.json()["tool"]["action"] == "删除文本", r.text[:300])
r = c.get("/api/vendor/quick-tools")
check("quick-tool persisted", len(r.json()["tools"]) == 1 and r.json()["tools"][0]["name"] == "替换嗯嗯")
r = c.delete(f"/api/vendor/quick-tools/{qid}")
check("DELETE quick-tool", r.status_code == 200 and c.get("/api/vendor/quick-tools").json()["tools"] == [])

# ---- G8 录音累计 ----
r = c.get("/api/vendor/org/members")
recs = [m["recording"] for m in r.json()["members"]]
check("recording computed", any(v != "暂无录音累计" for v in recs), str(recs[:6]))

# ---- G9 交付节点验收员 ----
r = c.get(f"/api/vendor/projects/{pid}/delivery-acceptors")
check("GET delivery-acceptors", r.status_code == 200 and len(r.json()["acceptors"]) > 0, r.text[:200])
acc = r.json()["acceptors"][0]

r = c.post(f"/api/vendor/projects/{pid}/deliveries/batches",
           json={"name": "P4批次", "tasks": 3, "hours": 1.5,
                 "nodes": [{"name": "P4节点A", "tasks": 3, "hours": 1.5, "acceptorId": acc["id"]}]})
check("POST batch with node acceptor", r.status_code == 200, r.text[:300])
bid = r.json()["id"]

dels = c.get(f"/api/vendor/projects/{pid}/deliveries").json()
node = next(n for n in dels["nodes"] if n["batchId"] == bid)
check("node acceptor bound", node["acceptorId"] == acc["id"] and node["acceptor"] == acc["name"],
      json.dumps(node, ensure_ascii=False))

other = next(a for a in r.json and c.get(f"/api/vendor/projects/{pid}/delivery-acceptors").json()["acceptors"] if a["id"] != acc["id"])
r = c.patch(f"/api/vendor/projects/{pid}/deliveries/nodes/{node['id']}", json={"acceptorId": other["id"]})
check("PATCH node acceptor", r.status_code == 200 and r.json()["node"]["acceptorId"] == other["id"], r.text[:300])

r = c.post(f"/api/vendor/projects/{pid}/deliveries/nodes", json={"name": "P4节点B", "acceptorId": acc["id"]})
check("POST node with acceptor", r.status_code == 200 and r.json()["node"]["acceptorId"] == acc["id"], r.text[:300])

# 清理测试数据（副本库，仅保持整洁）
d.execute("DELETE FROM project_sub_orgs WHERE project_id=?", (pid,))
d.execute("DELETE FROM delivery_nodes WHERE project_id=? AND name LIKE 'P4节点%'", (pid,))
d.execute("DELETE FROM delivery_batches WHERE id=?", (bid,))

print("\nFAILED:", fails if fails else "none")
sys.exit(1 if fails else 0)
