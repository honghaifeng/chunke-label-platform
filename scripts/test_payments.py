"""充值订单、钱包和支付回调幂等入账回归，使用临时数据库。"""
import os
import shutil
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.chdir(ROOT)

import app.db as d

TEMP_DIR = tempfile.mkdtemp(prefix="payments-test-", dir=os.path.join(ROOT, "data", "tmp"))
DB_PATH = os.path.join(TEMP_DIR, "test.db")
source = d.connect()
source.execute("PRAGMA wal_checkpoint(FULL)")
source.close()
shutil.copy(os.path.join(ROOT, "data", "chunke.db"), DB_PATH)
d.DB_PATH = DB_PATH
d.init_db()

from fastapi.testclient import TestClient
from app.main import app
from app import payments

fails = []


def check(name, condition, detail=""):
    print(("PASS " if condition else "FAIL ") + name + (f" :: {detail}" if detail and not condition else ""))
    if not condition:
        fails.append(name)


try:
    os.environ["XR_PAY_GATEWAY_TOKEN"] = "test-payment-token"
    os.environ["WX_MINIPROGRAM_SECRET"] = "test-secret"
    with TestClient(app) as client:
        login = client.post("/api/collection/auth/login", json={"username": "wangmin", "password": "chunke123"})
        token = login.json()["accessToken"]
        headers = {"Authorization": f"Bearer {token}"}
        user_id = login.json()["user"]["id"]
        d.execute("INSERT INTO collection_payment_payers(user_id,openid,updated_at) VALUES(?,?,?)",
                  (user_id, "test-openid", d.now()))

        payments._gateway_request = lambda path, method, payload=None: {
            "appId": "wxd4086674e6caa037", "mode": "short_series_coin", "signData": "{}",
            "paySig": "pay-sig", "signature": "signature",
        }
        class FakeSessionResponse:
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def read(self):
                return b'{"openid":"test-openid","session_key":"test-session-key"}'
        payments.urllib.request.urlopen = lambda request, timeout=10: FakeSessionResponse()
        legacy = client.post("/api/collection/payments/recharge", json={"amountFen": 100}, headers=headers)
        check("legacy JSAPI recharge disabled", legacy.status_code == 410)
        invalid = client.post("/api/collection/payments/virtual/recharge", json={"amountFen": 10, "code": "test"}, headers=headers)
        check("invalid recharge amount rejected", invalid.status_code == 400)
        created = client.post("/api/collection/payments/virtual/recharge", json={"amountFen": 100, "code": "test"}, headers=headers)
        check("virtual recharge order created", created.status_code == 200
              and created.json()["virtualParams"]["mode"] == "short_series_coin", created.text[:300])
        order_id = created.json()["orderId"]
        status = client.get(f"/api/collection/payments/orders/{order_id}", headers=headers)
        check("order starts pending", status.json()["order"]["status"] == "pending")
        wallet = client.get("/api/collection/payments/wallet", headers=headers)
        check("wallet starts zero", wallet.json()["balanceFen"] == 0)

        notify = {
            "out_trade_no": order_id, "transaction_id": "transaction-test", "trade_state": "SUCCESS",
            "amount": {"total": 100, "payer_total": 100},
        }
        unauthorized = client.post("/api/collection/payments/wechat/notify", json=notify)
        check("callback requires gateway token", unauthorized.status_code == 401)
        mismatch = dict(notify, amount={"total": 99})
        wrong = client.post("/api/collection/payments/wechat/notify", json=mismatch,
                            headers={"X-Payment-Gateway-Token": "test-payment-token"})
        check("callback amount mismatch rejected", wrong.status_code == 400)
        paid = client.post("/api/collection/payments/wechat/notify", json=notify,
                           headers={"X-Payment-Gateway-Token": "test-payment-token"})
        check("callback marks order paid", paid.status_code == 200 and paid.json()["code"] == "SUCCESS", paid.text[:300])
        wallet = client.get("/api/collection/payments/wallet", headers=headers).json()
        check("wallet credited once", wallet["balanceFen"] == 100 and len(wallet["ledger"]) == 1, str(wallet))
        repeated = client.post("/api/collection/payments/wechat/notify", json=notify,
                               headers={"X-Payment-Gateway-Token": "test-payment-token"})
        wallet = client.get("/api/collection/payments/wallet", headers=headers).json()
        check("callback idempotent", repeated.status_code == 200 and wallet["balanceFen"] == 100
              and len(wallet["ledger"]) == 1, str(wallet))
        status = client.get(f"/api/collection/payments/orders/{order_id}", headers=headers)
        check("order paid with transaction", status.json()["order"]["status"] == "paid"
              and status.json()["order"]["transactionId"] == "transaction-test")
        virtual_notice = {"out_trade_no": order_id, "WeChatPayInfo": {"TransactionId": "virtual-transaction"},
                          "CoinInfo": {"ActualPrice": 100}}
        virtual_paid = client.post("/api/collection/payments/virtual/notify", json=virtual_notice,
                                   headers={"X-Payment-Gateway-Token": "test-payment-token"})
        check("virtual delivery callback accepted", virtual_paid.status_code == 200
              and virtual_paid.json()["code"] == "SUCCESS", virtual_paid.text[:300])
        wallet = client.get("/api/collection/payments/wallet", headers=headers).json()
        check("wallet displays 100 coins per yuan", wallet["tokenBalance"] == 100 and wallet["tokenRate"] == 100
              and wallet["ledger"][0]["description"] == "购买方言币", str(wallet))

        below_wechat_minimum = client.post("/api/collection/payments/withdraw", json={"tokenAmount": 9}, headers=headers)
        check("below WeChat minimum rejected", below_wechat_minimum.status_code == 400)
        withdrawal = client.post("/api/collection/payments/withdraw", json={"tokenAmount": 100}, headers=headers)
        check("withdrawal freezes coins", withdrawal.status_code == 200
              and withdrawal.json()["withdrawal"]["status"] == "pending_review", withdrawal.text[:300])
        withdrawal_id = withdrawal.json()["withdrawal"]["id"]
        wallet = client.get("/api/collection/payments/wallet", headers=headers).json()
        check("withdrawal frozen amount correct", wallet["tokenFrozen"] == 100 and wallet["tokenAvailable"] == 0)
        insufficient = client.post("/api/collection/payments/withdraw", json={"tokenAmount": 100}, headers=headers)
        check("insufficient withdrawal rejected", insufficient.status_code == 409)
        admin_login = client.post("/api/collection/auth/login", json={"username": "admin", "password": "chunke123"})
        admin_headers = {"Authorization": "Bearer " + admin_login.json()["accessToken"]}
        approved = client.post(f"/api/collection/payments/admin/withdrawals/{withdrawal_id}/review",
                               json={"result": "approved"}, headers=admin_headers)
        check("withdrawal review approved", approved.status_code == 200)
        payments._gateway_request = lambda path, method, payload=None: {
            "appId": "wxd4086674e6caa037", "mode": "short_series_coin", "signData": "{}",
            "paySig": "pay-sig", "signature": "signature", "package_info": "transfer-package",
            "transfer_bill_no": "transfer-bill-no", "state": "SUCCESS",
        }
        transferred = client.post(f"/api/collection/payments/admin/withdrawals/{withdrawal_id}/transfer", headers=admin_headers)
        check("transfer bill created", transferred.status_code == 200
              and transferred.json()["withdrawal"]["packageInfo"] == "transfer-package", transferred.text[:300])
        paid_withdrawal = client.get(f"/api/collection/payments/withdrawals/{withdrawal_id}", headers=headers)
        check("withdrawal marked paid", paid_withdrawal.json()["withdrawal"]["status"] == "paid")
        wallet = client.get("/api/collection/payments/wallet", headers=headers).json()
        check("paid withdrawal debits balance and settles", wallet["tokenBalance"] == 0 and wallet["tokenAvailable"] == 0
              and wallet["tokenFrozen"] == 0 and wallet["tokenSettled"] == 100, str(wallet))
        repeated_withdrawal = client.post("/api/collection/payments/withdraw", json={"tokenAmount": 100}, headers=headers)
        check("paid coins cannot be withdrawn again", repeated_withdrawal.status_code == 409)
        client.get(f"/api/collection/payments/withdrawals/{withdrawal_id}", headers=headers)
        wallet = client.get("/api/collection/payments/wallet", headers=headers).json()
        check("paid status sync is idempotent", wallet["tokenBalance"] == 0 and wallet["tokenSettled"] == 100)

        d.execute("UPDATE collection_wallet_accounts SET balance_fen=balance_fen+100 WHERE user_id=?", (user_id,))
        second = client.post("/api/collection/payments/withdraw", json={"tokenAmount": 100}, headers=headers)
        second_id = second.json()["withdrawal"]["id"]
        cancelled = client.post(f"/api/collection/payments/withdrawals/{second_id}/cancel", headers=headers)
        check("pending withdrawal cancelled and unfrozen", cancelled.status_code == 200
              and cancelled.json()["withdrawal"]["status"] == "cancelled")
        wallet = client.get("/api/collection/payments/wallet", headers=headers).json()
        check("cancel restores available coins without debit", wallet["tokenBalance"] == 100 and wallet["tokenAvailable"] == 100
              and wallet["tokenFrozen"] == 0, str(wallet))
finally:
    shutil.rmtree(TEMP_DIR, ignore_errors=True)

print("\nFAILED:", fails if fails else "none")
sys.exit(1 if fails else 0)
