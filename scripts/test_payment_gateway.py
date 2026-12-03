"""微信支付网关签名、回调解密和下单参数回归。"""
import base64
import datetime
import os
import sys
import tempfile
from types import SimpleNamespace

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.chdir(ROOT)

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography import x509
from cryptography.x509.oid import NameOID

from app import payment_gateway as gateway

TEMP = tempfile.TemporaryDirectory(prefix="xr-pay-test-")
key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
private_pem = key.private_bytes(
    serialization.Encoding.PEM,
    serialization.PrivateFormat.TraditionalOpenSSL,
    serialization.NoEncryption(),
)
subject = issuer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "1401720202")])
certificate = (
    x509.CertificateBuilder()
    .subject_name(subject).issuer_name(issuer).public_key(key.public_key())
    .serial_number(0x45154E)
    .not_valid_before(datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=1))
    .not_valid_after(datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=30))
    .sign(key, hashes.SHA256())
)
with open(os.path.join(TEMP.name, "apiclient_key.pem"), "wb") as file:
    file.write(private_pem)
with open(os.path.join(TEMP.name, "apiclient_cert.pem"), "wb") as file:
    file.write(certificate.public_bytes(serialization.Encoding.PEM))

os.environ.update({
    "WECHAT_PAY_V3_CERT_DIR": TEMP.name,
    "WECHAT_PAY_V3_API_KEY": "a" * 32,
    "WECHAT_PAY_V3_MCH_ID": "1401720202",
    "XR_PAY_APPID": "wxd4086674e6caa037",
    "XR_PAY_GATEWAY_TOKEN": "test-gateway-token",
    "XR_PAY_NOTIFY_URL": "https://example.com/notify",
})

public_path = os.path.join(TEMP.name, "wechat_pub.pem")
with open(public_path, "wb") as file:
    file.write(key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))
os.environ["XR_WECHAT_PUBLIC_KEY_PATH"] = public_path
os.environ["XR_WECHAT_VERIFY_SIGNATURE"] = "true"
notification_body = b'{"resource":{}}'
notification_message = f"1234567890\ntest-nonce\n{notification_body.decode()}\n".encode()
notification_signature = base64.b64encode(key.sign(notification_message, padding.PKCS1v15(), hashes.SHA256())).decode()
notification_request = SimpleNamespace(headers={"wechatpay-signature": notification_signature,
                                                "wechatpay-timestamp": "1234567890", "wechatpay-nonce": "test-nonce"})
gateway.verify_notification(notification_request, notification_body)
print("PASS WeChat notification RSA verification")

signature = gateway.rsa_sign("test-message")
key.public_key().verify(base64.b64decode(signature), b"test-message", padding.PKCS1v15(), hashes.SHA256())
print("PASS RSA signature verification")
header = gateway.auth_header("POST", "/v3/pay/transactions/jsapi", "{}")
assert header.startswith("WECHATPAY2-SHA256-RSA2048") and 'serial_no="45154E"' in header
print("PASS APIv3 authorization header and certificate serial")

params = gateway.pay_params("prepay-test")
key.public_key().verify(
    base64.b64decode(params["paySign"]),
    f"wxd4086674e6caa037\n{params['timeStamp']}\n{params['nonceStr']}\nprepay_id=prepay-test\n".encode(),
    padding.PKCS1v15(), hashes.SHA256(),
)
print("PASS mini program payment parameters")

plaintext = b'{"out_trade_no":"ORDER1","trade_state":"SUCCESS","amount":{"total":100}}'
nonce = b"test-nonce-12"
ciphertext = AESGCM(b"a" * 32).encrypt(nonce, plaintext, b"transaction")
resource = {
    "nonce": nonce.decode(),
    "ciphertext": base64.b64encode(ciphertext).decode(),
    "associated_data": "transaction",
}
decrypted = gateway.decrypt_resource(resource)
assert decrypted["out_trade_no"] == "ORDER1" and decrypted["amount"]["total"] == 100
print("PASS callback AES-256-GCM decryption")

os.environ.update({
    "XR_VIRTUAL_OFFER_ID": "1450750988",
    "XR_VIRTUAL_APP_KEY": "production-test-key",
    "XR_VIRTUAL_SANDBOX_APP_KEY": "sandbox-test-key",
    "XR_VIRTUAL_NOTIFY_TOKEN": "notify-test-token",
})
virtual = gateway.virtual_pay_params({
    "outTradeNo": "ORDER001", "openid": "openid-test", "sessionKey": "session-test",
    "tokenAmount": 100, "envVersion": "develop", "platform": "android",
})
sign_data = __import__("json").loads(virtual["signData"])
assert virtual["mode"] == "short_series_coin" and sign_data["buyQuantity"] == 100
assert sign_data["env"] == 0 and "productId" not in sign_data and "goodsPrice" not in sign_data
assert virtual["paySig"] == gateway.hmac_sha256("production-test-key", "requestVirtualPayment&" + virtual["signData"])
assert virtual["signature"] == gateway.hmac_sha256("session-test", virtual["signData"])
print("PASS virtual coin parameters and signatures")
os.environ["XR_VIRTUAL_FORCE_PRODUCTION"] = "false"
sandbox = gateway.virtual_pay_params({
    "outTradeNo": "ORDER001", "openid": "openid-test", "sessionKey": "session-test",
    "tokenAmount": 100, "envVersion": "develop", "platform": "android",
})
assert __import__("json").loads(sandbox["signData"])["env"] == 1
assert sandbox["paySig"] == gateway.hmac_sha256("sandbox-test-key", "requestVirtualPayment&" + sandbox["signData"])
print("PASS explicit sandbox only for development testing")
os.environ["XR_VIRTUAL_FORCE_PRODUCTION"] = "true"
params = {"timestamp": "1234567890", "nonce": "test-nonce", "signature": "unused"}
params["signature"] = __import__("hashlib").sha1(
    "".join(sorted(["notify-test-token", params["timestamp"], params["nonce"]])).encode()).hexdigest()
notification = gateway.virtual_payload('{"out_trade_no":"ORDER1","CoinInfo":{"ActualPrice":100}}', params)
assert notification["out_trade_no"] == "ORDER1"
print("PASS virtual coin notification signature")

os.environ["XR_VIRTUAL_ENCODING_AES_KEY"] = "A" * 43
message = b'{"out_trade_no":"ORDER001"}'
raw = os.urandom(16) + len(message).to_bytes(4, "big") + message + b"wxd4086674e6caa037"
raw += bytes([16 - len(raw) % 16]) * (16 - len(raw) % 16)
aes_key = base64.b64decode("A" * 43 + "=")
encryptor = gateway.Cipher(gateway.algorithms.AES(aes_key), gateway.modes.CBC(aes_key[:16])).encryptor()
encrypted = base64.b64encode(encryptor.update(raw) + encryptor.finalize()).decode()
params["msg_signature"] = __import__("hashlib").sha1(
    "".join(sorted(["notify-test-token", params["timestamp"], params["nonce"], encrypted])).encode()).hexdigest()
decrypted = gateway.virtual_payload(__import__("json").dumps({"Encrypt": encrypted}), params)
assert decrypted["out_trade_no"] == "ORDER001"
print("PASS encrypted virtual notification decryption")

original_request = gateway.api_request
try:
    gateway.api_request = lambda method, path, payload=None: {"prepay_id": "prepay-test"}
    request = SimpleNamespace(headers={"x-payment-gateway-token": "test-gateway-token"})
    order = gateway.create_jsapi({"outTradeNo": "ORDER1", "openid": "openid-test", "amount": 100}, request)
    assert order["prepayId"] == "prepay-test" and order["payParams"]["package"] == "prepay_id=prepay-test"
    print("PASS JSAPI order response mapping")
    try:
        gateway.create_transfer({"outBillNo": "A" * 32, "openid": "openid-test", "amount": 9}, request)
        raise AssertionError("0.09 yuan transfer must be rejected")
    except gateway.HTTPException as exc:
        assert exc.status_code == 400
    captured = {}
    gateway.api_request = lambda method, path, payload=None: captured.update({"method": method, "path": path, "payload": payload}) or {
        "package_info": "transfer-package", "transfer_bill_no": "bill-test", "state": "WAIT_USER_CONFIRM"
    }
    gateway.create_transfer({"outBillNo": "A" * 32, "openid": "openid-test", "amount": 10}, request)
    assert captured["path"] == "/v3/fund-app/mch-transfer/transfer-bills"
    assert captured["payload"]["transfer_amount"] == 10
    assert captured["payload"]["user_recv_style"] == {"type": "CONFIRM_PAGE"}
    print("PASS transfer minimum and 24-hour confirmation payload")
finally:
    gateway.api_request = original_request
    TEMP.cleanup()
