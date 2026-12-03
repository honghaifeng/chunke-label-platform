"""XR方言留声机支付网关：JSAPI与虚拟代币支付签名、查单及通知处理。"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from functools import lru_cache
from typing import Any

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.x509 import load_pem_x509_certificate
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import PlainTextResponse

app = FastAPI(title="XR方言留声机微信支付网关", docs_url=None, redoc_url=None, openapi_url=None)
WECHAT_API = "https://api.mch.weixin.qq.com"


def env(name: str, default: str = "") -> str:
    return os.getenv(name, default).strip().strip('"').strip("'")


def config() -> dict:
    return {
        "appId": env("XR_PAY_APPID", "wxd4086674e6caa037"),
        "mchId": env("WECHAT_PAY_V3_MCH_ID", "1401720202"),
        "apiKey": env("WECHAT_PAY_V3_API_KEY"),
        "certDir": env("WECHAT_PAY_V3_CERT_DIR", "/root/1401720202_20260314_cert"),
        "notifyUrl": env("XR_PAY_NOTIFY_URL", "https://www.pianai.love/xrpay/api/payment/wechat/notify"),
        "gatewayToken": env("XR_PAY_GATEWAY_TOKEN"),
        "collectionNotifyUrl": env("XR_COLLECTION_NOTIFY_URL", "https://label.tmpchunke.com/api/collection/payments/wechat/notify"),
        "publicKeyPath": env("XR_WECHAT_PUBLIC_KEY_PATH", "/opt/xr-payment-gateway/pub_key.pem"),
        "virtualOfferId": env("XR_VIRTUAL_OFFER_ID"),
        "virtualAppKey": env("XR_VIRTUAL_APP_KEY"),
        "virtualSandboxAppKey": env("XR_VIRTUAL_SANDBOX_APP_KEY"),
        "virtualNotifyToken": env("XR_VIRTUAL_NOTIFY_TOKEN"),
        "virtualAesKey": env("XR_VIRTUAL_ENCODING_AES_KEY"),
        "virtualNotifyUrl": env("XR_VIRTUAL_NOTIFY_URL", "https://label.tmpchunke.com/api/collection/payments/virtual/notify"),
    }


@lru_cache(maxsize=1)
def private_key():
    with open(os.path.join(config()["certDir"], "apiclient_key.pem"), "rb") as key_file:
        return serialization.load_pem_private_key(key_file.read(), password=None)


@lru_cache(maxsize=1)
def wechat_public_key():
    with open(config()["publicKeyPath"], "rb") as key_file:
        return serialization.load_pem_public_key(key_file.read())


def verify_notification(request: Request, raw_body: bytes) -> None:
    if env("XR_WECHAT_VERIFY_SIGNATURE", "false").lower() not in ("1", "true", "yes"):
        return
    signature = request.headers.get("wechatpay-signature", "")
    timestamp = request.headers.get("wechatpay-timestamp", "")
    nonce = request.headers.get("wechatpay-nonce", "")
    if not signature or not timestamp or not nonce:
        raise HTTPException(401, "微信支付通知缺少验签信息")
    message = f"{timestamp}\n{nonce}\n{raw_body.decode('utf-8')}\n".encode("utf-8")
    try:
        wechat_public_key().verify(base64.b64decode(signature), message, padding.PKCS1v15(), hashes.SHA256())
    except Exception as exc:
        raise HTTPException(401, "微信支付通知验签失败") from exc


@lru_cache(maxsize=1)
def cert_serial_no() -> str:
    with open(os.path.join(config()["certDir"], "apiclient_cert.pem"), "rb") as cert_file:
        certificate = load_pem_x509_certificate(cert_file.read())
    return format(certificate.serial_number, "X")


def rsa_sign(message: str) -> str:
    signature = private_key().sign(message.encode("utf-8"), padding.PKCS1v15(), hashes.SHA256())
    return base64.b64encode(signature).decode("ascii")


def auth_header(method: str, url_path: str, body: str = "") -> str:
    timestamp = str(int(time.time()))
    nonce = secrets.token_hex(16)
    message = f"{method}\n{url_path}\n{timestamp}\n{nonce}\n{body}\n"
    return (
        'WECHATPAY2-SHA256-RSA2048 '
        f'mchid="{config()["mchId"]}",nonce_str="{nonce}",timestamp="{timestamp}",'
        f'serial_no="{cert_serial_no()}",signature="{rsa_sign(message)}"'
    )


def api_request(method: str, url_path: str, payload: dict | None = None) -> dict:
    body = json.dumps(payload, ensure_ascii=False) if payload is not None else ""
    request = urllib.request.Request(
        WECHAT_API + url_path,
        data=body.encode("utf-8") if body else None,
        method=method,
        headers={"Accept": "application/json", "Content-Type": "application/json",
                 "Authorization": auth_header(method, url_path, body)},
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            text = response.read().decode("utf-8")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:500]
        raise HTTPException(exc.code, f"微信支付接口返回错误：{detail}") from exc
    except urllib.error.URLError as exc:
        raise HTTPException(502, "微信支付接口暂时不可用") from exc
    return json.loads(text) if text else {}


def pay_params(prepay_id: str) -> dict:
    timestamp = str(int(time.time()))
    nonce = secrets.token_hex(16)
    package = f"prepay_id={prepay_id}"
    message = f"{config()['appId']}\n{timestamp}\n{nonce}\n{package}\n"
    return {"timeStamp": timestamp, "nonceStr": nonce, "package": package,
            "signType": "RSA", "paySign": rsa_sign(message)}


def decrypt_resource(resource: dict) -> dict:
    api_key = config()["apiKey"]
    if len(api_key.encode("utf-8")) != 32:
        raise HTTPException(500, "商户 APIv3 密钥必须为 32 字节")
    try:
        plaintext = AESGCM(api_key.encode("utf-8")).decrypt(
            resource["nonce"].encode("utf-8"),
            base64.b64decode(resource["ciphertext"]),
            (resource.get("associated_data") or "").encode("utf-8") or None,
        )
        return json.loads(plaintext.decode("utf-8"))
    except (KeyError, ValueError) as exc:
        raise HTTPException(400, "微信支付回调解密失败") from exc


def assert_internal(request: Request) -> None:
    expected = config()["gatewayToken"]
    if not expected or not secrets.compare_digest(request.headers.get("x-payment-gateway-token", ""), expected):
        raise HTTPException(401, "支付网关鉴权失败")


@app.get("/health")
def health():
    cfg = config()
    key_path = os.path.join(cfg["certDir"], "apiclient_key.pem")
    cert_path = os.path.join(cfg["certDir"], "apiclient_cert.pem")
    return {"ok": True, "ready": bool(cfg["appId"] and cfg["mchId"] and cfg["apiKey"] and cfg["gatewayToken"]
                                       and os.path.isfile(key_path) and os.path.isfile(cert_path)),
            "appId": cfg["appId"], "mchId": cfg["mchId"],
            "virtualReady": bool(cfg["virtualOfferId"] and cfg["virtualAppKey"] and cfg["virtualNotifyToken"]),
            "virtualEnvironment": "production" if env("XR_VIRTUAL_FORCE_PRODUCTION", "true").lower() in ("1", "true", "yes") else "dynamic"}


@app.post("/internal/jsapi/create")
def create_jsapi(body: dict, request: Request):
    assert_internal(request)
    out_trade_no = str(body.get("outTradeNo") or "").strip()
    openid = str(body.get("openid") or "").strip()
    description = str(body.get("description") or "XR方言留声机账户充值").strip()[:127]
    try:
        amount = int(body.get("amount"))
    except (TypeError, ValueError) as exc:
        raise HTTPException(400, "充值金额格式不正确") from exc
    if not out_trade_no or len(out_trade_no) > 32:
        raise HTTPException(400, "商户订单号不能为空且不能超过32字符")
    if not openid:
        raise HTTPException(400, "缺少微信用户 openid")
    if amount < 1:
        raise HTTPException(400, "充值金额必须大于0")
    result = api_request("POST", "/v3/pay/transactions/jsapi", {
        "appid": config()["appId"], "mchid": config()["mchId"], "description": description,
        "out_trade_no": out_trade_no, "notify_url": config()["notifyUrl"],
        "amount": {"total": amount, "currency": "CNY"}, "payer": {"openid": openid},
    })
    prepay_id = result.get("prepay_id")
    if not prepay_id:
        raise HTTPException(502, "微信支付下单响应缺少 prepay_id")
    return {"outTradeNo": out_trade_no, "prepayId": prepay_id, "payParams": pay_params(prepay_id)}


@app.get("/internal/jsapi/query/{out_trade_no}")
def query_jsapi(out_trade_no: str, request: Request):
    assert_internal(request)
    path = f"/v3/pay/transactions/out-trade-no/{urllib.parse.quote(out_trade_no)}?mchid={urllib.parse.quote(config()['mchId'])}"
    return api_request("GET", path)


@app.post("/api/payment/wechat/notify")
async def wechat_notify(request: Request):
    raw_body = await request.body()
    verify_notification(request, raw_body)
    body = json.loads(raw_body.decode("utf-8"))
    resource = body.get("resource") or {}
    decrypted = decrypt_resource(resource)
    payload = json.dumps(decrypted, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        config()["collectionNotifyUrl"], data=payload, method="POST",
        headers={"Content-Type": "application/json", "X-Payment-Gateway-Token": config()["gatewayToken"]},
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            result = json.loads(response.read().decode("utf-8"))
    except (urllib.error.URLError, ValueError) as exc:
        raise HTTPException(502, "充值入账服务暂时不可用") from exc
    return result


@app.post("/internal/jsapi/decrypt")
def internal_decrypt(body: dict, request: Request):
    assert_internal(request)
    return decrypt_resource(body.get("resource") or {})


def hmac_sha256(key: str, message: str) -> str:
    return hmac.new(key.encode("utf-8"), message.encode("utf-8"), hashlib.sha256).hexdigest()


def virtual_pay_params(body: dict) -> dict:
    out_trade_no = str(body.get("outTradeNo") or "")
    session_key = str(body.get("sessionKey") or "")
    openid = str(body.get("openid") or "")
    try:
        token_amount = int(body.get("tokenAmount"))
    except (TypeError, ValueError) as exc:
        raise HTTPException(400, "方言币数量必须为整数") from exc
    if not 8 <= len(out_trade_no) <= 32 or out_trade_no.startswith("_"):
        raise HTTPException(400, "商户订单号应为 8～32 字符且不能以下划线开头")
    if not session_key or not openid:
        raise HTTPException(400, "微信登录态或 openid 不完整")
    if token_amount < 100:
        raise HTTPException(400, "单次购买不能少于 100 方言币")
    env_version = str(body.get("envVersion") or "release")
    force_production = env("XR_VIRTUAL_FORCE_PRODUCTION", "true").lower() in ("1", "true", "yes")
    use_sandbox = env_version in ("develop", "trial") and not force_production
    app_key = config()["virtualSandboxAppKey"] if use_sandbox else config()["virtualAppKey"]
    if not config()["virtualOfferId"] or not app_key:
        raise HTTPException(503, "虚拟支付尚未配置 offerId 或对应环境的 AppKey")
    sign_data_obj = {
        "offerId": config()["virtualOfferId"],
        "buyQuantity": token_amount,
        "env": 1 if use_sandbox else 0,
        "currencyType": "CNY",
        "outTradeNo": out_trade_no,
        "attach": json.dumps({"openid": openid, "type": "xr_coin"}, ensure_ascii=False, separators=(",", ":")),
    }
    if body.get("platform") in ("android", "ios"):
        sign_data_obj["platform"] = body["platform"]
    sign_data = json.dumps(sign_data_obj, ensure_ascii=False, separators=(",", ":"))
    return {
        "appId": config()["appId"], "mode": "short_series_coin", "signData": sign_data,
        "paySig": hmac_sha256(app_key, "requestVirtualPayment&" + sign_data),
        "signature": hmac_sha256(session_key, sign_data),
    }


@app.post("/internal/virtual/params")
def virtual_params(body: dict, request: Request):
    assert_internal(request)
    return virtual_pay_params(body)


@app.post("/internal/transfer/create")
def create_transfer(body: dict, request: Request):
    assert_internal(request)
    out_bill_no = str(body.get("outBillNo") or "")
    openid = str(body.get("openid") or "")
    try:
        amount = int(body.get("amount"))
    except (TypeError, ValueError) as exc:
        raise HTTPException(400, "提现金额格式不正确") from exc
    if len(out_bill_no) != 32 or not out_bill_no.isalnum():
        raise HTTPException(400, "转账单号必须为 32 位字母或数字")
    if not openid or amount < 10:
        raise HTTPException(400, "收款用户不正确，或提现金额低于微信支付单笔最低 0.10 元")
    return api_request("POST", "/v3/fund-app/mch-transfer/transfer-bills", {
        "appid": config()["appId"],
        "out_bill_no": out_bill_no,
        "transfer_scene_id": env("XR_TRANSFER_SCENE_ID", "1000"),
        "openid": openid,
        "transfer_amount": amount,
        "transfer_remark": "方言采集任务酬劳",
        "transfer_scene_report_infos": [
            {"info_type": "岗位类型", "info_content": "方言发音人"},
            {"info_type": "报酬说明", "info_content": "方言录音采集酬劳"},
        ],
        "user_recv_style": {"type": "CONFIRM_PAGE"},
    })


@app.get("/internal/transfer/query/{out_bill_no}")
def query_transfer(out_bill_no: str, request: Request):
    assert_internal(request)
    return api_request("GET", f"/v3/fund-app/mch-transfer/transfer-bills/{out_bill_no}")


def virtual_signature(params: dict, encrypted: str = "") -> bool:
    token = config()["virtualNotifyToken"]
    if not token:
        return False
    values = [token, str(params.get("timestamp") or ""), str(params.get("nonce") or "")]
    if encrypted:
        values.append(encrypted)
    expected = hashlib.sha1("".join(sorted(values)).encode("utf-8")).hexdigest()
    actual = str(params.get("msg_signature") or params.get("signature") or "")
    return hmac.compare_digest(expected, actual)


def decrypt_virtual_notification(encrypted: str) -> dict:
    try:
        aes_key = base64.b64decode(config()["virtualAesKey"] + "=")
        if len(aes_key) != 32:
            raise ValueError("EncodingAESKey 长度错误")
        cipher = Cipher(algorithms.AES(aes_key), modes.CBC(aes_key[:16]))
        decryptor = cipher.decryptor()
        decrypted = decryptor.update(base64.b64decode(encrypted)) + decryptor.finalize()
        padding_size = decrypted[-1]
        if padding_size < 1 or padding_size > 32:
            raise ValueError("Padding 错误")
        unpadded = decrypted[:-padding_size]
        message_length = int.from_bytes(unpadded[16:20], "big")
        message = unpadded[20:20 + message_length].decode("utf-8")
        appid = unpadded[20 + message_length:].decode("utf-8")
        if appid != config()["appId"]:
            raise ValueError("AppID 不匹配")
        return json.loads(message)
    except (ValueError, KeyError, UnicodeDecodeError) as exc:
        raise HTTPException(400, "虚拟支付加密通知解密失败") from exc


def virtual_payload(raw_body: str, params: dict) -> dict:
    try:
        body = json.loads(raw_body)
    except ValueError:
        body = {}
    if isinstance(body, dict) and body:
        encrypted = body.get("Encrypt") or body.get("encrypt") or ""
        if encrypted:
            if not virtual_signature(params, encrypted):
                raise HTTPException(403, "虚拟支付通知签名校验失败")
            return decrypt_virtual_notification(encrypted)
        if not virtual_signature(params):
            raise HTTPException(403, "虚拟支付通知签名校验失败")
        return body
    try:
        root = ET.fromstring(raw_body)
    except ET.ParseError as exc:
        raise HTTPException(400, "虚拟支付通知格式不正确") from exc
    if not virtual_signature(params):
        raise HTTPException(403, "虚拟支付通知签名校验失败")
    return {child.tag: child.text or "" for child in root}


@app.get("/api/payment/virtual/notify")
def verify_virtual_notify(signature: str = "", timestamp: str = "", nonce: str = "", echostr: str = ""):
    if not virtual_signature({"signature": signature, "timestamp": timestamp, "nonce": nonce}):
        raise HTTPException(403, "微信服务器接入验证失败")
    return PlainTextResponse(echostr)


@app.post("/api/payment/virtual/notify")
async def virtual_notify(request: Request):
    raw_body = (await request.body()).decode("utf-8")
    payload = virtual_payload(raw_body, dict(request.query_params))
    request_data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    forward = urllib.request.Request(
        config()["virtualNotifyUrl"], data=request_data, method="POST",
        headers={"Content-Type": "application/json", "X-Payment-Gateway-Token": config()["gatewayToken"]},
    )
    try:
        with urllib.request.urlopen(forward, timeout=15) as response:
            result = json.loads(response.read().decode("utf-8"))
    except (urllib.error.URLError, ValueError) as exc:
        raise HTTPException(502, "方言币发货入账服务暂时不可用") from exc
    return result
