"""把「普通话 / 方言」句子对 CSV 导入为公开采集批次。

用法示例：
    python scripts/import_dialect_csv.py \
        --csv "data/湖北省__恩施土家族苗族自治州__巴东县.csv" \
        --dialect "巴东方言" \
        --scenario "日常对话" \
        --copies 3

字段约定：
    普通话 -> standardized_text（普通话语义参考）
    方言   -> prompt_text（用户需要朗读的目标句）

CSV 字段名允许带 UTF-8 BOM，会自动去除。
"""
from __future__ import annotations

import argparse
import csv
import os
import re
import sys
import uuid
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.chdir(ROOT)

import app.db as db


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def parse_region_from_filename(filename: str) -> dict[str, str]:
    """从文件名解析省/市/县，支持 `湖北省__恩施土家族苗族自治州__巴东县.csv` 这类格式。"""
    base = os.path.splitext(os.path.basename(filename))[0]
    # 去掉可能的前缀，如 f_xxx-
    base = re.sub(r"^[a-f0-9_-]+-", "", base, flags=re.IGNORECASE)
    parts = [p.strip() for p in re.split(r"[_\-]+", base) if p.strip()]
    province = parts[0] if len(parts) > 0 else ""
    city = parts[1] if len(parts) > 1 else ""
    district = parts[2] if len(parts) > 2 else ""
    return {"province": province, "city": city, "district": district}


def read_csv(path: str) -> list[dict[str, str]]:
    with open(path, encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        rows = []
        for row in reader:
            # 兼容字段名带 BOM 或空格的情况
            normalized = {}
            for k, v in row.items():
                if k is None:
                    continue
                key = k.strip().lstrip("\ufeff")
                normalized[key] = (v or "").strip()
            rows.append(normalized)
    return rows


def resolve_admin_user(username: str) -> dict | None:
    return db.row("SELECT * FROM users WHERE username=? AND status='active'", (username,))


def ensure_schema() -> None:
    """幂等补齐 collection 相关表与字段，老库直接跑也能用。"""
    with db.connect() as conn:
        conn.executescript(
            """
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
              updated_at TEXT NOT NULL,
              import_group_id INTEGER,
              release_id INTEGER,
              eligibility_mode TEXT NOT NULL DEFAULT 'open'
            );
            CREATE TABLE IF NOT EXISTS collection_batch_items(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              batch_id INTEGER NOT NULL,
              position INTEGER NOT NULL,
              prompt_text TEXT NOT NULL,
              standardized_text TEXT NOT NULL DEFAULT '',
              transcript TEXT NOT NULL DEFAULT '',
              reference_seconds REAL,
              entity TEXT NOT NULL DEFAULT '',
              source_row INTEGER,
              metadata_json TEXT NOT NULL DEFAULT '{}',
              import_item_id INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_collection_batch_items_batch ON collection_batch_items(batch_id,position);
            """
        )
        conn.commit()


def batch_no_for(region: dict[str, str]) -> str:
    slug = "-".join(p for p in (region["province"], region["city"], region["district"]) if p)
    return f"YJSH-DIALECT-{slug}"


def import_csv(
    csv_path: str,
    dialect: str,
    scenario: str,
    copies: int,
    recommended_seconds: float,
    assignment_mode: str,
    admin_username: str,
    dry_run: bool = False,
) -> dict:
    if not os.path.isfile(csv_path):
        raise FileNotFoundError(f"CSV 文件不存在：{csv_path}")

    rows = read_csv(csv_path)
    if not rows:
        raise ValueError("CSV 为空或无法解析")

    # 校验必要字段
    sample = rows[0]
    if "方言" not in sample or "普通话" not in sample:
        raise ValueError(f"CSV 缺少必要字段「方言」或「普通话」，当前字段：{list(sample.keys())}")

    region = parse_region_from_filename(csv_path)
    batch_no = batch_no_for(region)

    if dry_run:
        return {
            "batchNo": batch_no,
            "region": region,
            "dialect": dialect,
            "scenario": scenario,
            "itemCount": len(rows),
            "preview": [
                {"position": i, "promptText": r["方言"], "standardizedText": r["普通话"]}
                for i, r in enumerate(rows[:5], 1)
            ],
            "dryRun": True,
        }

    admin = resolve_admin_user(admin_username)
    if not admin:
        raise ValueError(f"管理员账号不存在或已停用：{admin_username}")

    ensure_schema()

    existing = db.row("SELECT id FROM collection_batches WHERE batch_no=?", (batch_no,))
    if existing:
        raise ValueError(
            f"批次已存在：{batch_no}（id={existing['id']}）。"
            f"如需重新导入，请先删除原批次或修改文件名。"
        )

    title = f"{dialect} · {region['district'] or region['city'] or region['province']}{scenario}采集"
    ts = now()
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        cur = conn.execute(
            "INSERT INTO collection_batches(batch_no,title,tenant_id,assignment_mode,dialect,province,city,district,"
            "scenario,recommended_seconds,copies_required,status,created_by,created_at,updated_at,eligibility_mode)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,'open',?,?,?,?)",
            (
                batch_no,
                title,
                admin.get("tenant_id"),
                assignment_mode,
                dialect,
                region["province"],
                region["city"],
                region["district"],
                scenario,
                recommended_seconds,
                copies,
                admin["id"],
                ts,
                ts,
                "open",
            ),
        )
        batch_id = cur.lastrowid
        for position, row in enumerate(rows, 1):
            prompt = row["方言"].strip()
            standard = row["普通话"].strip() or prompt
            if not prompt:
                continue
            conn.execute(
                "INSERT INTO collection_batch_items(batch_id,position,prompt_text,standardized_text,transcript,"
                "reference_seconds,source_row,metadata_json) VALUES(?,?,?,?,?,?,?,?)",
                (
                    batch_id,
                    position,
                    prompt,
                    standard,
                    prompt,
                    recommended_seconds,
                    position,
                    "{}",
                ),
            )
        conn.commit()

    return {
        "batchId": batch_id,
        "batchNo": batch_no,
        "title": title,
        "region": region,
        "dialect": dialect,
        "scenario": scenario,
        "itemCount": len(rows),
        "copiesRequired": copies,
        "recommendedSeconds": recommended_seconds,
        "assignmentMode": assignment_mode,
        "createdBy": admin_username,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="把「普通话 / 方言」CSV 导入为公开采集批次")
    parser.add_argument("--csv", required=True, help="CSV 文件路径")
    parser.add_argument("--dialect", default="", help="方言名称，如「巴东方言」。默认从文件名最后一个地区名推断")
    parser.add_argument("--scenario", default="日常生活", help="场景标签，默认「日常生活」")
    parser.add_argument("--copies", type=int, default=1, help="每条语料需要采集的份数，默认 1")
    parser.add_argument("--recommended-seconds", type=float, default=15, help="建议录音时长，默认 15 秒")
    parser.add_argument("--assignment-mode", default="public", choices=["public", "targeted"], help="采集方式")
    parser.add_argument("--admin-user", default="honghaifeng", help="创建批次的管理员用户名")
    parser.add_argument("--dry-run", action="store_true", help="仅预览，不写入数据库")
    args = parser.parse_args()

    region = parse_region_from_filename(args.csv)
    dialect = args.dialect or region["district"] or region["city"] or "方言"
    if not dialect.endswith("方言") and not dialect.endswith("话"):
        dialect += "方言"

    result = import_csv(
        csv_path=args.csv,
        dialect=dialect,
        scenario=args.scenario,
        copies=args.copies,
        recommended_seconds=args.recommended_seconds,
        assignment_mode=args.assignment_mode,
        admin_username=args.admin_user,
        dry_run=args.dry_run,
    )

    print("导入结果：")
    for key, value in result.items():
        if key == "preview":
            print(f"  {key}:")
            for item in value:
                print(f"    [{item['position']:2d}] 方: {item['promptText'][:40]}")
                print(f"         普: {item['standardizedText'][:40]}")
        else:
            print(f"  {key}: {value}")


if __name__ == "__main__":
    main()
