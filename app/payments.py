"""XR方言留声机钱包、微信充值订单与幂等入账。"""
from __future__ import annotations

import json
import os
import secrets
import urllib.error
import urllib.parse
import urllib.request
import uuid
from types import SimpleNamespace
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request

from . import collection, db

router = APIRouter(prefix="/api/collection/payments", tags=["XR钱包与微信支付"])

SCHEMA = """
CREATE TABLE IF NOT EXISTS collection_wallet_accounts(
  user_id INTEGER PRIMARY KEY,
  balance_fen INTEGER NOT NULL DEFAULT 0,
  frozen_fen INTEGER NOT NULL DEFAULT 0,
  settled_fen INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_wallet_ledger(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  entry_type TEXT NOT NULL,
  amount_fen INTEGER NOT NULL,
  reference_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(entry_type,reference_type,reference_id)
);
CREATE TABLE IF NOT EXISTS collection_payment_orders(
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  openid TEXT NOT NULL,
  amount_fen INTEGER NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  prepay_id TEXT NOT NULL DEFAULT '',
  transaction_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  paid_at TEXT,
  token_amount INTEGER NOT NULL DEFAULT 0,
  channel TEXT NOT NULL DEFAULT 'jsapi'
);
CREATE TABLE IF NOT EXISTS collection_payment_payers(
  user_id INTEGER PRIMARY KEY,
  openid TEXT UNIQUE NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_withdrawals(
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  openid TEXT NOT NULL,
  amount_fen INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_review',
  package_info TEXT NOT NULL DEFAULT '',
  transaction_id TEXT NOT NULL DEFAULT '',
  review_comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  reviewed_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collection_ledger_user ON collection_wallet_ledger(user_id,created_at);
CREATE INDEX IF NOT EXISTS idx_collection_payment_orders_user ON collection_payment_orders(user_id,created_at);
"""


def init_schema() -> None:
    with db.connect() as conn:
        conn.executescript(SCHEMA)
        order_columns = {row["name"] for row in conn.execute("PRAGMA table_info(collection_payment_orders)").fetchall()}
        if "token_amount" not in order_columns:
            conn.execute("ALTER TABLE collection_payment_orders ADD COLUMN token_amount INTEGER NOT NULL DEFAULT 0")
        if "channel" not in order_columns:
            conn.execute("ALTER TABLE collection_payment_orders ADD COLUMN channel TEXT NOT NULL DEFAULT 'jsapi'")
        conn.commit()


def _gateway_config() -> tuple[str, str]:
    return (os.getenv("XR_PAY_GATEWAY_URL", "https://www.pianai.love/xrpay").rstrip("/"),
            os.getenv("XR_PAY_GATEWAY_TOKEN", ""))


def _gateway_request(path: str, method: str, payload: dict | None = None) -> dict:
    base, token = _gateway_config()
    if not token:
        raise HTTPException(503, "服务端尚未配置支付网关")
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    request = urllib.request.Request(base + path, data=data, method=method,
                                     headers={"Content-Type": "application/json", "X-Payment-Gateway-Token": token})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:500]
        raise HTTPException(exc.code, f"支付网关处理失败：{detail}") from exc
    except (urllib.error.URLError, ValueError) as exc:
        raise HTTPException(502, "支付网关暂时不可用") from exc


def _openid(user: dict) -> str:
    if user["username"].startswith("wx_"):
        return user["username"][3:]
    binding = db.row("SELECT openid FROM collection_payment_payers WHERE user_id=?", (user["id"],))
    if not binding:
        raise HTTPException(400, "请先绑定微信支付用户身份")
    return binding["openid"]


def _order_out(order: dict) -> dict:
    return {"orderId": order["id"], "amountFen": order["amount_fen"], "description": order["description"],
            "status": order["status"], "transactionId": order["transaction_id"],
            "tokenAmount": order.get("token_amount") or order["amount_fen"], "channel": order.get("channel") or "jsapi",
            "createdAt": order["created_at"], "paidAt": order["paid_at"]}


def _ensure_account(user_id: int) -> None:
    db.execute("INSERT OR IGNORE INTO collection_wallet_accounts(user_id,updated_at) VALUES(?,?)", (user_id, db.now()))


def _wallet_out(user_id: int) -> dict:
    _ensure_account(user_id)
    account = db.row("SELECT * FROM collection_wallet_accounts WHERE user_id=?", (user_id,))
    ledger = db.rows("SELECT * FROM collection_wallet_ledger WHERE user_id=? ORDER BY id DESC LIMIT 20", (user_id,))
    return {"balanceFen": account["balance_fen"], "frozenFen": account["frozen_fen"],
            "availableFen": account["balance_fen"] - account["frozen_fen"], "settledFen": account["settled_fen"],
            "tokenBalance": account["balance_fen"], "tokenFrozen": account["frozen_fen"],
            "tokenAvailable": account["balance_fen"] - account["frozen_fen"], "tokenSettled": account["settled_fen"],
            "tokenRate": 100,
            "ledger": [{"id": row["id"], "entryType": row["entry_type"], "amountFen": row["amount_fen"],
                        "tokenAmount": row["amount_fen"], "referenceType": row["reference_type"],
                        "referenceId": row["reference_id"], "description": row["description"],
                        "createdAt": row["created_at"]} for row in ledger]}


@router.get("/wallet")
def wallet(user: dict = Depends(collection.current_collector)):
    return _wallet_out(user["id"])


@router.post("/bind")
def bind_wechat(body: dict, user: dict = Depends(collection.current_collector)):
    code = str(body.get("code") or "").strip()
    if not code:
        raise HTTPException(400, "微信绑定凭证不能为空")
    appid = os.getenv("WX_MINIPROGRAM_APPID", "wxd4086674e6caa037")
    secret = os.getenv("WX_MINIPROGRAM_SECRET", "")
    if not secret:
        raise HTTPException(503, "服务端尚未配置微信小程序 AppSecret")
    query = urllib.parse.urlencode({"appid": appid, "secret": secret, "js_code": code,
                                    "grant_type": "authorization_code"})
    try:
        with urllib.request.urlopen("https://api.weixin.qq.com/sns/jscode2session?" + query, timeout=10) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except (urllib.error.URLError, ValueError) as exc:
        raise HTTPException(502, "微信身份服务暂时不可用") from exc
    openid = str(payload.get("openid") or "")
    if not openid:
        raise HTTPException(401, "微信身份绑定失败")
    other = db.row("SELECT user_id FROM collection_payment_payers WHERE openid=? AND user_id<>?", (openid, user["id"]))
    if other:
        raise HTTPException(409, "该微信身份已绑定其他平台账号")
    db.execute("INSERT INTO collection_payment_payers(user_id,openid,updated_at) VALUES(?,?,?)"
               " ON CONFLICT(user_id) DO UPDATE SET openid=excluded.openid,updated_at=excluded.updated_at",
               (user["id"], openid, db.now()))
    return {"ok": True}


@router.post("/recharge")
def recharge(body: dict, user: dict = Depends(collection.current_collector)):
    raise HTTPException(410, "虚拟钱包已升级为方言币，请使用小程序虚拟支付")


@router.post("/virtual/recharge")
def virtual_recharge(body: dict, user: dict = Depends(collection.current_collector)):
    try:
        amount = int(body.get("amountFen"))
    except (TypeError, ValueError) as exc:
        raise HTTPException(400, "购买金额必须为整数分") from exc
    if not 100 <= amount <= 1000000:
        raise HTTPException(400, "单次购买金额应为 1～10000 元")
    code = str(body.get("code") or "").strip()
    if not code:
        raise HTTPException(400, "缺少最新微信登录凭证")
    appid = os.getenv("WX_MINIPROGRAM_APPID", "wxd4086674e6caa037")
    secret = os.getenv("WX_MINIPROGRAM_SECRET", "")
    if not secret:
        raise HTTPException(503, "服务端尚未配置微信小程序 AppSecret")
    query = urllib.parse.urlencode({"appid": appid, "secret": secret, "js_code": code,
                                    "grant_type": "authorization_code"})
    try:
        with urllib.request.urlopen("https://api.weixin.qq.com/sns/jscode2session?" + query, timeout=10) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except (urllib.error.URLError, ValueError) as exc:
        raise HTTPException(502, "微信登录态服务暂时不可用") from exc
    openid = str(payload.get("openid") or "")
    session_key = str(payload.get("session_key") or "")
    if not openid or not session_key:
        raise HTTPException(401, "微信登录态已失效，请重新登录")
    if openid != _openid(user):
        raise HTTPException(409, "本次微信身份与当前平台账号不一致")
    order_id = uuid.uuid4().hex.upper()
    description = "购买方言币（1元=100方言币）"
    db.execute(
        "INSERT INTO collection_payment_orders(id,user_id,openid,amount_fen,description,status,created_at,token_amount,channel)"
        " VALUES(?,?,?,?,?,'pending',?,?,'virtual')",
        (order_id, user["id"], openid, amount, description, db.now(), amount),
    )
    try:
        result = _gateway_request("/internal/virtual/params", "POST", {
            "outTradeNo": order_id, "openid": openid, "sessionKey": session_key,
            "tokenAmount": amount, "envVersion": str(body.get("envVersion") or "release"),
            "platform": str(body.get("platform") or ""),
        })
    except HTTPException as exc:
        db.execute("UPDATE collection_payment_orders SET status='failed' WHERE id=?", (order_id,))
        raise exc
    return {"orderId": order_id, "virtualParams": result}


@router.get("/orders/{order_id}")
def order_status(order_id: str, user: dict = Depends(collection.current_collector)):
    order = db.row("SELECT * FROM collection_payment_orders WHERE id=?", (order_id,))
    if not order or order["user_id"] != user["id"]:
        raise HTTPException(404, "充值订单不存在")
    if order["status"] == "pending" and order.get("channel") != "virtual":
        try:
            remote = _gateway_request(f"/internal/jsapi/query/{order_id}", "GET")
            if remote.get("trade_state") == "SUCCESS":
                _, token = _gateway_config()
                wechat_notify({"out_trade_no": order_id, "transaction_id": remote.get("transaction_id", ""),
                               "trade_state": "SUCCESS", "amount": remote.get("amount") or {}},
                              SimpleNamespace(headers={"x-payment-gateway-token": token}))
                order = db.row("SELECT * FROM collection_payment_orders WHERE id=?", (order_id,))
        except HTTPException:
            pass
    return {"order": _order_out(order)}


@router.post("/wechat/notify")
def wechat_notify(body: dict, request: Request):
    _, expected = _gateway_config()
    if not expected or not secrets.compare_digest(request.headers.get("x-payment-gateway-token", ""), expected):
        raise HTTPException(401, "支付回调鉴权失败")
    out_trade_no = str(body.get("out_trade_no") or "")
    trade_state = str(body.get("trade_state") or "")
    if trade_state != "SUCCESS":
        return {"code": "SUCCESS", "message": "OK"}
    order = db.row("SELECT * FROM collection_payment_orders WHERE id=?", (out_trade_no,))
    if not order:
        raise HTTPException(404, "充值订单不存在")
    amount = (body.get("amount") or {}).get("total")
    if amount != order["amount_fen"]:
        raise HTTPException(400, "支付回调金额与订单不一致")
    if order["status"] == "paid":
        return {"code": "SUCCESS", "message": "OK"}
    transaction_id = str(body.get("transaction_id") or "")
    now = db.now()
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        current = conn.execute("SELECT status FROM collection_payment_orders WHERE id=?", (out_trade_no,)).fetchone()
        if current and current["status"] == "paid":
            conn.commit()
            return {"code": "SUCCESS", "message": "OK"}
        conn.execute("INSERT OR IGNORE INTO collection_wallet_accounts(user_id,updated_at) VALUES(?,?)",
                     (order["user_id"], now))
        conn.execute(
            "INSERT INTO collection_wallet_ledger(user_id,entry_type,amount_fen,reference_type,reference_id,description,created_at)"
            " VALUES(?,?,?,?,?,?,?)",
            (order["user_id"], "recharge", order["amount_fen"], "payment_order", out_trade_no,
             "购买方言币" if order.get("channel") == "virtual" else "微信支付充值", now),
        )
        conn.execute("UPDATE collection_wallet_accounts SET balance_fen=balance_fen+?,updated_at=? WHERE user_id=?",
                     (order["amount_fen"], now, order["user_id"]))
        conn.execute("UPDATE collection_payment_orders SET status='paid',transaction_id=?,paid_at=? WHERE id=?",
                     (transaction_id, now, out_trade_no))
        conn.commit()
    db.log(order["user_id"], "collection_recharge", out_trade_no, f"充值 {order['amount_fen']} 分")
    return {"code": "SUCCESS", "message": "OK"}


@router.post("/virtual/notify")
def virtual_notify(body: dict, request: Request):
    _, expected = _gateway_config()
    if not expected or not secrets.compare_digest(request.headers.get("x-payment-gateway-token", ""), expected):
        raise HTTPException(401, "虚拟支付通知鉴权失败")
    order_id = str(body.get("out_trade_no") or body.get("OutTradeNo") or body.get("outTradeNo") or "")
    order = db.row("SELECT * FROM collection_payment_orders WHERE id=?", (order_id,))
    if not order:
        raise HTTPException(404, "方言币订单不存在")
    pay_info = body.get("WeChatPayInfo") or body.get("weChatPayInfo") or {}
    transaction_id = str(pay_info.get("TransactionId") or body.get("transaction_id") or f"virtual:{order_id}")
    coin_info = body.get("CoinInfo") or body.get("GoodsInfo") or {}
    actual_price = coin_info.get("ActualPrice")
    if actual_price is not None and int(actual_price) != order["amount_fen"]:
        raise HTTPException(400, "虚拟支付通知金额与订单不一致")
    return wechat_notify({"out_trade_no": order_id, "transaction_id": transaction_id,
                          "trade_state": "SUCCESS", "amount": {"total": order["amount_fen"]}},
                         SimpleNamespace(headers={"x-payment-gateway-token": expected}))


def _withdrawal_out(row: dict) -> dict:
    return {"id": row["id"], "amountFen": row["amount_fen"], "tokenAmount": row["amount_fen"],
            "status": row["status"], "packageInfo": row["package_info"], "openId": row["openid"],
            "transactionId": row["transaction_id"],
            "reviewComment": row["review_comment"], "createdAt": row["created_at"], "updatedAt": row["updated_at"]}


def _owned_withdrawal(withdrawal_id: str, user: dict) -> dict:
    row = db.row("SELECT * FROM collection_withdrawals WHERE id=?", (withdrawal_id,))
    if not row or row["user_id"] != user["id"]:
        raise HTTPException(404, "提现申请不存在")
    return row


def _sync_withdrawal(row: dict) -> dict:
    if row["status"] != "transferring":
        return row
    try:
        result = _gateway_request(f"/internal/transfer/query/{row['id']}", "GET")
    except HTTPException:
        return row
    state = result.get("state")
    now = db.now()
    if state == "SUCCESS":
        with db.connect() as conn:
            conn.execute("UPDATE collection_withdrawals SET status='paid',package_info=?,updated_at=? WHERE id=?",
                         (result.get("package_info") or row["package_info"], now, row["id"]))
            conn.execute("UPDATE collection_wallet_accounts SET balance_fen=MAX(0,balance_fen-?),frozen_fen=MAX(0,frozen_fen-?),settled_fen=settled_fen+?,updated_at=? WHERE user_id=?",
                         (row["amount_fen"], row["amount_fen"], row["amount_fen"], now, row["user_id"]))
            conn.commit()
    elif state in ("FAIL", "CANCELLED"):
        with db.connect() as conn:
            conn.execute("UPDATE collection_withdrawals SET status='failed',updated_at=? WHERE id=?", (now, row["id"]))
            conn.execute("UPDATE collection_wallet_accounts SET frozen_fen=MAX(0,frozen_fen-?),updated_at=? WHERE user_id=?",
                         (row["amount_fen"], now, row["user_id"]))
            conn.commit()
    elif result.get("package_info"):
        db.execute("UPDATE collection_withdrawals SET package_info=?,updated_at=? WHERE id=?",
                   (result["package_info"], now, row["id"]))
    return db.row("SELECT * FROM collection_withdrawals WHERE id=?", (row["id"],))


@router.post("/withdraw")
def withdraw(body: dict, user: dict = Depends(collection.current_collector)):
    try:
        amount = int(body.get("amountFen") or body.get("tokenAmount"))
    except (TypeError, ValueError) as exc:
        raise HTTPException(400, "提现方言币必须为整数") from exc
    if amount < 10:
        raise HTTPException(400, "微信支付单笔最低 0.10 元，即 10 方言币")
    openid = _openid(user)
    withdrawal_id = uuid.uuid4().hex.upper()
    now = db.now()
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        cur = conn.execute(
            "UPDATE collection_wallet_accounts SET frozen_fen=frozen_fen+?,updated_at=?"
            " WHERE user_id=? AND balance_fen-frozen_fen>=?",
            (amount, now, user["id"], amount),
        )
        if not cur.rowcount:
            raise HTTPException(409, "可提现方言币不足")
        conn.execute(
            "INSERT INTO collection_withdrawals(id,user_id,openid,amount_fen,status,created_at,updated_at)"
            " VALUES(?,?,?,?,'pending_review',?,?)",
            (withdrawal_id, user["id"], openid, amount, now, now),
        )
        conn.commit()
    return {"withdrawal": _withdrawal_out(db.row("SELECT * FROM collection_withdrawals WHERE id=?", (withdrawal_id,)))}


@router.get("/withdrawals")
def withdrawals(user: dict = Depends(collection.current_collector)):
    rows = db.rows("SELECT * FROM collection_withdrawals WHERE user_id=? ORDER BY created_at DESC LIMIT 50", (user["id"],))
    return {"items": [_withdrawal_out(_sync_withdrawal(row) if row["status"] == "transferring" else row) for row in rows]}


@router.get("/withdrawals/{withdrawal_id}")
def withdrawal_status(withdrawal_id: str, user: dict = Depends(collection.current_collector)):
    row = _owned_withdrawal(withdrawal_id, user)
    return {"withdrawal": _withdrawal_out(_sync_withdrawal(row))}


@router.post("/withdrawals/{withdrawal_id}/cancel")
def cancel_withdrawal(withdrawal_id: str, user: dict = Depends(collection.current_collector)):
    row = _owned_withdrawal(withdrawal_id, user)
    if row["status"] != "pending_review":
        raise HTTPException(409, "当前状态不能取消")
    now = db.now()
    with db.connect() as conn:
        conn.execute("UPDATE collection_withdrawals SET status='cancelled',updated_at=? WHERE id=?", (now, withdrawal_id))
        conn.execute("UPDATE collection_wallet_accounts SET frozen_fen=MAX(0,frozen_fen-?),updated_at=? WHERE user_id=?",
                     (row["amount_fen"], now, user["id"]))
        conn.commit()
    return {"withdrawal": _withdrawal_out(db.row("SELECT * FROM collection_withdrawals WHERE id=?", (withdrawal_id,)))}


@router.get("/admin/withdrawals")
def admin_withdrawals(status: str = "all", user: dict = Depends(collection.current_collector)):
    collection._assert_manager(user)
    clauses = [] if status == "all" else ["w.status=?"]
    args = () if status == "all" else (status,)
    where = " WHERE " + " AND ".join(clauses) if clauses else ""
    if user["platform_role"] != "platform_admin":
        where += " AND u.tenant_id=?" if where else " WHERE u.tenant_id=?"
        args += (user.get("tenant_id"),)
    rows = db.rows("SELECT w.*,u.name speaker_name FROM collection_withdrawals w JOIN users u ON u.id=w.user_id" +
                   where + " ORDER BY w.created_at DESC LIMIT 100", args)
    return {"items": [{**_withdrawal_out(row), "speakerName": row["speaker_name"]} for row in rows]}


@router.post("/admin/withdrawals/{withdrawal_id}/review")
def review_withdrawal(withdrawal_id: str, body: dict, user: dict = Depends(collection.current_collector)):
    collection._assert_manager(user)
    row = db.row("SELECT * FROM collection_withdrawals WHERE id=?", (withdrawal_id,))
    if not row:
        raise HTTPException(404, "提现申请不存在")
    if row["status"] != "pending_review":
        raise HTTPException(409, "该提现申请已完成审核")
    result = str(body.get("result") or "")
    if result not in ("approved", "rejected"):
        raise HTTPException(400, "审核结论不正确")
    comment = str(body.get("comment") or "").strip()
    if result == "rejected" and not comment:
        raise HTTPException(400, "拒绝提现必须填写原因")
    now = db.now()
    with db.connect() as conn:
        conn.execute("UPDATE collection_withdrawals SET status=?,review_comment=?,reviewed_at=?,updated_at=? WHERE id=?",
                     (result, comment, now, now, withdrawal_id))
        if result == "rejected":
            conn.execute("UPDATE collection_wallet_accounts SET frozen_fen=MAX(0,frozen_fen-?),updated_at=? WHERE user_id=?",
                         (row["amount_fen"], now, row["user_id"]))
        conn.commit()
    return {"withdrawal": _withdrawal_out(db.row("SELECT * FROM collection_withdrawals WHERE id=?", (withdrawal_id,)))}


@router.post("/admin/withdrawals/{withdrawal_id}/transfer")
def transfer_withdrawal(withdrawal_id: str, user: dict = Depends(collection.current_collector)):
    collection._assert_manager(user)
    row = db.row("SELECT * FROM collection_withdrawals WHERE id=?", (withdrawal_id,))
    if not row:
        raise HTTPException(404, "提现申请不存在")
    if row["status"] != "approved":
        raise HTTPException(409, "提现申请未审核通过或已发起付款")
    result = _gateway_request("/internal/transfer/create", "POST", {
        "outBillNo": withdrawal_id, "openid": row["openid"], "amount": row["amount_fen"],
    })
    db.execute("UPDATE collection_withdrawals SET status='transferring',package_info=?,transaction_id=?,updated_at=? WHERE id=?",
               (result.get("package_info") or "", result.get("transfer_bill_no") or "", db.now(), withdrawal_id))
    return {"withdrawal": _withdrawal_out(db.row("SELECT * FROM collection_withdrawals WHERE id=?", (withdrawal_id,)))}
