"""内置轻量 AI 引擎：纯 CPU、单机可跑、无外部 worker。

- 图像检测：YOLOv8n（ONNX Runtime），COCO 80 类 → 项目业务类映射
- 语音识别：SenseVoice（sherpa-onnx）+ Silero VAD 切分，带时间戳 / 情感 / 事件
- 视频：按时间抽帧检测（复用 YOLO）、CSRT 单目标跟踪（OpenCV）
- 点云：.bin / .pcd / .ply 解析为点数组（numpy）

模型文件放在 CK_MODELS_DIR（默认 data/models）：
  yolov8n.onnx
  silero_vad.onnx
  sense-voice/model.onnx, sense-voice/tokens.txt

原则：全部真实推理，依赖或模型缺失时返回明确错误，不伪造结果。
"""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import time
import wave

import numpy as np

from . import db

MODELS_DIR = os.environ.get("CK_MODELS_DIR") or os.path.join(db.DATA_DIR, "models")
YOLO_PATH = os.path.join(MODELS_DIR, "yolov8n.onnx")
VAD_PATH = os.path.join(MODELS_DIR, "silero_vad.onnx")
SV_DIR = os.path.join(MODELS_DIR, "sense-voice")

COCO = ["person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat", "traffic light",
        "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat", "dog", "horse", "sheep", "cow",
        "elephant", "bear", "zebra", "giraffe", "backpack", "umbrella", "handbag", "tie", "suitcase", "frisbee",
        "skis", "snowboard", "sports ball", "kite", "baseball bat", "baseball glove", "skateboard", "surfboard",
        "tennis racket", "bottle", "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple",
        "sandwich", "orange", "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair", "couch",
        "potted plant", "bed", "dining table", "toilet", "tv", "laptop", "mouse", "remote", "keyboard",
        "cell phone", "microwave", "oven", "toaster", "sink", "refrigerator", "book", "clock", "vase",
        "scissors", "teddy bear", "hair drier", "toothbrush"]
COCO_ZH = {"person": "行人", "bicycle": "自行车", "car": "轿车", "motorcycle": "摩托车", "bus": "公交车",
           "train": "火车", "truck": "货车", "boat": "船", "traffic light": "交通灯", "fire hydrant": "消防栓",
           "stop sign": "停车标志", "bench": "长椅", "bird": "鸟", "cat": "猫", "dog": "狗", "backpack": "背包",
           "umbrella": "雨伞", "handbag": "手提包", "suitcase": "行李箱", "bottle": "瓶子", "cup": "杯子",
           "bowl": "碗", "chair": "椅子", "couch": "沙发", "potted plant": "盆栽", "bed": "床",
           "dining table": "餐桌", "tv": "电视", "laptop": "笔记本电脑", "cell phone": "手机",
           "microwave": "微波炉", "oven": "烤箱", "refrigerator": "冰箱", "book": "书", "clock": "时钟",
           "vase": "花瓶"}
# 项目业务类关键字 → 可归入的 COCO 类（按项目标签动态匹配）
ZH_ALIAS = {"行人": ["person"], "人": ["person"], "乘客": ["person"], "顾客": ["person"], "轿车": ["car"],
            "汽车": ["car", "truck", "bus"], "车辆": ["car", "truck", "bus", "motorcycle", "bicycle"],
            "小汽车": ["car"], "货车": ["truck"], "卡车": ["truck"], "公交车": ["bus"], "巴士": ["bus"],
            "摩托车": ["motorcycle"], "电动车": ["motorcycle", "bicycle"], "自行车": ["bicycle"],
            "非机动车": ["bicycle", "motorcycle"], "交通灯": ["traffic light"], "红绿灯": ["traffic light"],
            "交通标志": ["stop sign"], "商品": ["bottle", "cup", "bowl", "book", "vase", "cell phone", "laptop"],
            "商品主体": ["bottle", "cup", "bowl", "book", "vase"], "瓶装": ["bottle"], "家电": ["tv", "microwave", "oven", "refrigerator", "laptop"],
            "电视": ["tv"], "冰箱": ["refrigerator"], "沙发": ["couch"], "椅子": ["chair"], "餐桌": ["dining table"],
            "宠物": ["cat", "dog"], "猫": ["cat"], "狗": ["dog"]}


def models_status() -> dict:
    return {"yolo": os.path.exists(YOLO_PATH), "vad": os.path.exists(VAD_PATH),
            "sense_voice": os.path.exists(os.path.join(SV_DIR, "model.onnx"))}


# ---------------------------------------------------------------- 图像检测
_yolo = None


def yolo_ready() -> bool:
    if not os.path.exists(YOLO_PATH):
        return False
    try:
        import onnxruntime  # noqa: F401
        import cv2  # noqa: F401
        return True
    except ImportError:
        return False


def _yolo_session():
    global _yolo
    if _yolo is None:
        import onnxruntime as ort
        so = ort.SessionOptions()
        so.intra_op_num_threads = max(1, min(4, os.cpu_count() or 2))
        _yolo = ort.InferenceSession(YOLO_PATH, so, providers=["CPUExecutionProvider"])
    return _yolo


def class_mapping(classes: list[str] | None) -> dict[str, str]:
    """COCO 英文类 → 项目业务类。只映射项目里真的有的类，映射不到的保留中文通用名。"""
    out: dict[str, str] = {}
    for zh in classes or []:
        keys = ZH_ALIAS.get(zh) or [k for k, v in COCO_ZH.items() if v == zh]
        if not keys:
            keys = [k for alias, ks in ZH_ALIAS.items() if alias in zh for k in ks]
        for k in keys:
            out.setdefault(k, zh)
    return out


def detect_image(path: str, classes: list[str] | None = None, min_conf: float = 0.25,
                 img: "np.ndarray | None" = None) -> dict:
    if not yolo_ready():
        return {"ok": False, "error": "内置检测模型未就绪：缺少 data/models/yolov8n.onnx 或 onnxruntime/opencv 依赖"}
    import cv2
    started = time.time()
    if img is None:
        img = cv2.imread(path)
    if img is None:
        return {"ok": False, "error": "无法读取图片文件"}
    H, W = img.shape[:2]
    s = 640 / max(H, W)
    nh, nw = max(1, int(H * s)), max(1, int(W * s))
    canvas = np.full((640, 640, 3), 114, np.uint8)
    canvas[:nh, :nw] = cv2.resize(img, (nw, nh))
    x = canvas[:, :, ::-1].transpose(2, 0, 1)[None].astype(np.float32) / 255.0
    sess = _yolo_session()
    out = sess.run(None, {sess.get_inputs()[0].name: x})[0][0]
    boxes, scores = out[:4].T, out[4:].T
    cls = scores.argmax(1)
    conf = scores.max(1)
    keep = conf >= min_conf
    boxes, cls, conf = boxes[keep], cls[keep], conf[keep]
    result = []
    if len(boxes):
        xyxy = np.stack([boxes[:, 0] - boxes[:, 2] / 2, boxes[:, 1] - boxes[:, 3] / 2,
                         boxes[:, 0] + boxes[:, 2] / 2, boxes[:, 1] + boxes[:, 3] / 2], 1) / s
        xywh = np.stack([xyxy[:, 0], xyxy[:, 1], xyxy[:, 2] - xyxy[:, 0], xyxy[:, 3] - xyxy[:, 1]], 1)
        idx = cv2.dnn.NMSBoxes(xywh.tolist(), conf.tolist(), float(min_conf), 0.45)
        mapping = class_mapping(classes)
        for i in np.array(idx).reshape(-1):
            en = COCO[int(cls[i])]
            x1, y1, x2, y2 = [float(v) for v in xyxy[i]]
            x1, y1 = max(0.0, x1), max(0.0, y1)
            x2, y2 = min(float(W), x2), min(float(H), y2)
            if x2 - x1 < 2 or y2 - y1 < 2:
                continue
            result.append({
                "cls": mapping.get(en) or COCO_ZH.get(en) or en,
                "cls_id": int(cls[i]), "conf": round(float(conf[i]), 4),
                "x": round(x1 / W, 6), "y": round(y1 / H, 6), "w": round((x2 - x1) / W, 6), "h": round((y2 - y1) / H, 6),
                "auto_cls": en, "mapped": en in mapping,
            })
    result.sort(key=lambda b: -b["conf"])
    return {"ok": True, "engine": "yolov8n-onnx", "img_size": {"w": W, "h": H},
            "elapsed_ms": int((time.time() - started) * 1000), "boxes": result[:200]}


# ---------------------------------------------------------------- 语音识别
_asr = None
EMOTION_ZH = {"NEUTRAL": "中性", "HAPPY": "高兴", "ANGRY": "愤怒", "SAD": "悲伤", "FEARFUL": "恐惧",
              "DISGUSTED": "厌恶", "SURPRISED": "惊讶"}
EVENT_ZH = {"BGM": "背景音乐", "Applause": "掌声", "Laughter": "笑声", "Cry": "哭声", "Sneeze": "喷嚏",
            "Breath": "呼吸", "Cough": "咳嗽"}


def asr_ready() -> bool:
    st = models_status()
    if not (st["vad"] and st["sense_voice"]):
        return False
    try:
        import sherpa_onnx  # noqa: F401
        return bool(shutil.which("ffmpeg"))
    except ImportError:
        return False


def _asr_recognizer():
    global _asr
    if _asr is None:
        import sherpa_onnx
        _asr = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=os.path.join(SV_DIR, "model.onnx"), tokens=os.path.join(SV_DIR, "tokens.txt"),
            num_threads=max(1, min(4, os.cpu_count() or 2)), use_itn=True, language="auto", debug=False)
    return _asr


def _to_wav16k(path: str) -> tuple[np.ndarray, float]:
    tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
    tmp.close()
    try:
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", path, "-ac", "1", "-ar", "16000",
                        "-f", "wav", tmp.name], check=True, capture_output=True, timeout=600)
        with wave.open(tmp.name, "rb") as w:
            frames = w.readframes(w.getnframes())
        samples = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
        return samples, len(samples) / 16000.0
    finally:
        try:
            os.remove(tmp.name)
        except OSError:
            pass


def transcribe(path: str, with_emotion: bool = False) -> dict:
    if not asr_ready():
        return {"ok": False, "error": "内置语音识别未就绪：需要 sherpa-onnx、ffmpeg 以及 data/models 下的 SenseVoice 与 VAD 模型"}
    import sherpa_onnx
    started = time.time()
    try:
        samples, duration = _to_wav16k(path)
    except subprocess.CalledProcessError as exc:
        return {"ok": False, "error": f"音频解码失败：{(exc.stderr or b'').decode(errors='ignore')[-200:]}"}
    rec = _asr_recognizer()
    cfg = sherpa_onnx.VadModelConfig()
    cfg.silero_vad.model = VAD_PATH
    cfg.silero_vad.threshold = 0.5
    cfg.silero_vad.min_silence_duration = 0.3
    cfg.silero_vad.min_speech_duration = 0.25
    cfg.silero_vad.max_speech_duration = 12
    cfg.sample_rate = 16000
    vad = sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=60)
    win = cfg.silero_vad.window_size
    segments: list[dict] = []

    def drain(flush: bool = False):
        if flush:
            vad.flush()
        while not vad.empty():
            seg = vad.front
            st = rec.create_stream()
            st.accept_waveform(16000, seg.samples)
            rec.decode_stream(st)
            r = st.result
            text = (r.text or "").strip()
            if text:
                emo = EMOTION_ZH.get(str(getattr(r, "emotion", "") or "").strip("<|>").upper(), "中性")
                ev = str(getattr(r, "event", "") or "").strip("<|>")
                segments.append({
                    "start": round(seg.start / 16000.0, 2),
                    "end": round((seg.start + len(seg.samples)) / 16000.0, 2),
                    "text": text, "spk": None, "emotion": emo if with_emotion else "中性",
                    "lang": str(getattr(r, "lang", "") or "").strip("<|>"),
                    "events": [EVENT_ZH[ev]] if ev in EVENT_ZH else [],
                    "source": "ai",
                })
            vad.pop()

    for i in range(0, len(samples), win):
        chunk = samples[i:i + win]
        if len(chunk) < win:
            chunk = np.pad(chunk, (0, win - len(chunk)))
        vad.accept_waveform(chunk)
        drain()
    drain(flush=True)
    if not segments and duration > 0:
        # VAD 没切出语音：整段识别一次，避免静默返回空
        st = rec.create_stream()
        st.accept_waveform(16000, samples)
        rec.decode_stream(st)
        text = (st.result.text or "").strip()
        if text:
            segments.append({"start": 0.0, "end": round(duration, 2), "text": text, "spk": None,
                             "emotion": "中性", "events": [], "source": "ai"})
    return {"ok": True, "engine": "sense-voice-onnx", "duration": round(duration, 2),
            "text": "".join(s["text"] for s in segments), "segments": segments,
            "elapsed_ms": int((time.time() - started) * 1000)}


# ---------------------------------------------------------------- 视频
def video_frame(path: str, t: float):
    """用 ffmpeg 抽取 t 秒处的一帧（BGR ndarray）。"""
    import cv2
    tmp = tempfile.NamedTemporaryFile(suffix=".jpg", delete=False)
    tmp.close()
    try:
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-ss", f"{max(0.0, t):.3f}", "-i", path,
                        "-frames:v", "1", "-q:v", "3", tmp.name], check=True, capture_output=True, timeout=60)
        return cv2.imread(tmp.name)
    finally:
        try:
            os.remove(tmp.name)
        except OSError:
            pass


def detect_video_frame(path: str, t: float, classes: list[str] | None = None, min_conf: float = 0.3) -> dict:
    if not yolo_ready():
        return {"ok": False, "error": "内置检测模型未就绪"}
    if not shutil.which("ffmpeg"):
        return {"ok": False, "error": "未安装 ffmpeg，无法抽帧"}
    try:
        img = video_frame(path, t)
    except subprocess.CalledProcessError as exc:
        return {"ok": False, "error": f"抽帧失败：{(exc.stderr or b'').decode(errors='ignore')[-200:]}"}
    if img is None:
        return {"ok": False, "error": "抽帧失败：视频无法解码"}
    res = detect_image(path, classes, min_conf, img=img)
    res["t"] = round(float(t), 3)
    return res


def track_box(path: str, box: dict, t0: float, t1: float, fps: float = 5.0, step: float = 0.0) -> dict:
    """CSRT 跟踪：从 t0 的框开始，到 t1 为止每 1/fps 秒输出一个关键帧（归一化坐标）。"""
    import cv2
    if not hasattr(cv2, "TrackerCSRT_create"):
        return {"ok": False, "error": "当前 OpenCV 不含 CSRT 跟踪器"}
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        return {"ok": False, "error": "视频无法打开"}
    started = time.time()
    vfps = cap.get(cv2.CAP_PROP_FPS) or 25.0
    W, H = cap.get(cv2.CAP_PROP_FRAME_WIDTH), cap.get(cv2.CAP_PROP_FRAME_HEIGHT)
    cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, t0) * 1000)
    ok, frame = cap.read()
    if not ok:
        cap.release()
        return {"ok": False, "error": "无法读取起始帧"}
    tracker = cv2.TrackerCSRT_create()
    init = (box["x"] * W, box["y"] * H, max(2.0, box["w"] * W), max(2.0, box["h"] * H))
    tracker.init(frame, tuple(int(v) for v in init))
    keyframes = [{"t": round(t0, 3), "x": box["x"], "y": box["y"], "w": box["w"], "h": box["h"]}]
    every = max(1, int(round(vfps / max(0.5, fps))))
    n = 0
    t = t0
    lost = False
    while t < t1:
        ok, frame = cap.read()
        if not ok:
            break
        n += 1
        t = cap.get(cv2.CAP_PROP_POS_MSEC) / 1000.0
        found, bb = tracker.update(frame)
        if not found:
            lost = True
            break
        if n % every == 0:
            x, y, w, h = bb
            keyframes.append({"t": round(t, 3), "x": round(x / W, 5), "y": round(y / H, 5),
                              "w": round(w / W, 5), "h": round(h / H, 5)})
        if time.time() - started > 90:
            break
    cap.release()
    return {"ok": True, "engine": "opencv-csrt", "keyframes": keyframes, "lost": lost,
            "elapsed_ms": int((time.time() - started) * 1000)}


# ---------------------------------------------------------------- 点云
def load_points(path: str, max_points: int = 60000) -> dict:
    ext = os.path.splitext(path)[1].lower()
    pts: np.ndarray
    inten: np.ndarray | None = None
    if ext == ".bin":
        raw = np.fromfile(path, dtype=np.float32)
        if raw.size % 4 == 0:
            raw = raw.reshape(-1, 4)
            pts, inten = raw[:, :3], raw[:, 3]
        elif raw.size % 3 == 0:
            pts = raw.reshape(-1, 3)
        else:
            return {"ok": False, "error": "无法识别的 .bin 点云布局（支持 xyz / xyzi float32）"}
    elif ext == ".pcd":
        pts, inten = _read_pcd(path)
    elif ext == ".ply":
        pts, inten = _read_ply(path)
    elif ext in (".txt", ".csv", ".xyz"):
        arr = np.loadtxt(path, delimiter=None if ext != ".csv" else ",", ndmin=2)
        pts = arr[:, :3].astype(np.float32)
        inten = arr[:, 3].astype(np.float32) if arr.shape[1] > 3 else None
    else:
        return {"ok": False, "error": f"不支持的点云格式 {ext}"}
    pts = pts.astype(np.float32)
    good = np.isfinite(pts).all(1)
    pts = pts[good]
    if inten is not None:
        inten = inten[good]
    total = int(len(pts))
    if total > max_points:
        idx = np.random.default_rng(0).choice(total, max_points, replace=False)
        idx.sort()
        pts = pts[idx]
        inten = inten[idx] if inten is not None else None
    if inten is not None and inten.size:
        mx = float(inten.max()) or 1.0
        inten = inten / (255.0 if mx > 1.5 else 1.0)
    return {"ok": True, "total": total, "count": int(len(pts)),
            "points": [round(float(v), 3) for v in pts.reshape(-1)],
            "intensity": [round(float(v), 3) for v in inten] if inten is not None else []}


def _read_pcd(path: str):
    with open(path, "rb") as f:
        header: dict[str, list[str]] = {}
        while True:
            line = f.readline().decode("ascii", errors="ignore").strip()
            if not line:
                continue
            k, _, v = line.partition(" ")
            header[k.upper()] = v.split()
            if k.upper() == "DATA":
                break
        fields = header.get("FIELDS", ["x", "y", "z"])
        sizes = [int(s) for s in header.get("SIZE", ["4"] * len(fields))]
        types = header.get("TYPE", ["F"] * len(fields))
        counts = [int(c) for c in header.get("COUNT", ["1"] * len(fields))]
        n = int(header.get("POINTS", header.get("WIDTH", ["0"]))[0])
        data = header["DATA"][0].lower()
        if data == "ascii":
            arr = np.loadtxt(f, ndmin=2)
            cols = {}
            i = 0
            for name, c in zip(fields, counts):
                cols[name] = arr[:, i]
                i += c
        elif data == "binary":
            dt = []
            for name, s, t, c in zip(fields, sizes, types, counts):
                np_t = {"F": "f", "I": "i", "U": "u"}[t] + str(s)
                dt.append((name, np_t, (c,)) if c > 1 else (name, np_t))
            arr = np.frombuffer(f.read(), dtype=np.dtype(dt), count=n)
            cols = {name: arr[name].astype(np.float32).reshape(len(arr), -1)[:, 0] for name in fields}
        else:
            raise ValueError("暂不支持 binary_compressed PCD，请先用 pcl_convert_pcd_ascii_binary 转换")
    pts = np.stack([cols["x"], cols["y"], cols["z"]], 1)
    inten = cols.get("intensity")
    return pts, (inten.astype(np.float32) if inten is not None else None)


def _read_ply(path: str):
    with open(path, "rb") as f:
        props: list[tuple[str, str]] = []
        n = 0
        fmt = "ascii"
        in_vertex = False
        while True:
            line = f.readline().decode("ascii", errors="ignore").strip()
            if line.startswith("format"):
                fmt = line.split()[1]
            elif line.startswith("element"):
                _, name, cnt = line.split()[:3]
                in_vertex = name == "vertex"
                if in_vertex:
                    n = int(cnt)
            elif line.startswith("property") and in_vertex:
                parts = line.split()
                if parts[1] != "list":
                    props.append((parts[2], parts[1]))
            elif line == "end_header":
                break
        tmap = {"float": "f4", "float32": "f4", "double": "f8", "uchar": "u1", "uint8": "u1", "int": "i4",
                "int32": "i4", "ushort": "u2", "short": "i2", "uint": "u4"}
        if fmt == "ascii":
            arr = np.loadtxt(f, max_rows=n, ndmin=2)
            cols = {name: arr[:, i] for i, (name, _) in enumerate(props)}
        else:
            order = "<" if "little" in fmt else ">"
            dt = np.dtype([(name, order + tmap.get(t, "f4")) for name, t in props])
            arr = np.frombuffer(f.read(dt.itemsize * n), dtype=dt, count=n)
            cols = {name: arr[name].astype(np.float32) for name, _ in props}
    pts = np.stack([cols["x"], cols["y"], cols["z"]], 1)
    inten = cols.get("intensity") or cols.get("scalar_intensity")
    return pts, (np.asarray(inten, dtype=np.float32) if inten is not None else None)


def document_text(path: str, max_chars: int = 20000) -> str:
    """从 PDF / TXT / MD 抽取纯文本（PDF 依赖 pypdf；扫描件无文字时返回空）。"""
    if not path or not os.path.exists(path):
        return ""
    ext = os.path.splitext(path)[1].lower()
    try:
        if ext in (".txt", ".md", ".csv", ".json"):
            with open(path, encoding="utf-8", errors="ignore") as f:
                return f.read(max_chars)
        if ext == ".pdf":
            try:
                from pypdf import PdfReader
            except ImportError:
                return ""
            out: list[str] = []
            for page in PdfReader(path).pages[:50]:
                out.append(page.extract_text() or "")
                if sum(len(x) for x in out) > max_chars:
                    break
            return "\n".join(out)[:max_chars]
    except Exception:
        return ""
    return ""


def status() -> list[dict]:
    st = models_status()
    try:
        import cv2  # noqa: F401
        cv = True
    except ImportError:
        cv = False
    return [
        {"name": "图像检测", "desc": "YOLOv8n · ONNX Runtime（本地 CPU）" if yolo_ready() else
         ("缺少模型 data/models/yolov8n.onnx" if not st["yolo"] else "缺少 onnxruntime / opencv 依赖"),
         "kind": "detect", "online": yolo_ready()},
        {"name": "语音识别", "desc": "SenseVoice · sherpa-onnx + Silero VAD（本地 CPU）" if asr_ready() else
         "缺少 sherpa-onnx / ffmpeg 或 data/models 下的 SenseVoice、VAD 模型", "kind": "asr", "online": asr_ready()},
        {"name": "视频跟踪", "desc": "OpenCV CSRT 单目标跟踪 + 抽帧检测" if cv and yolo_ready() else "缺少 opencv 或检测模型",
         "kind": "track", "online": cv and yolo_ready()},
    ]
