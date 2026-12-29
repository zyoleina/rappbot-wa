import os
os.environ["TF_CPP_MIN_LOG_LEVEL"] = "3"

import csv
import io
import json
import sys
import zipfile
import numpy as np

try:
    from ai_edge_litert.interpreter import Interpreter
except ImportError:
    try:
        from tflite_runtime.interpreter import Interpreter
    except ImportError:
        from tensorflow.lite.python.interpreter import Interpreter

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
MODEL_PATH = os.path.join(BASE_DIR, "yamnet.tflite")
CSV_PATH = os.path.join(BASE_DIR, "yamnet_class_map.csv")
TXT_PATH = os.path.join(BASE_DIR, "yamnet_label_list.txt")

TRAP_KEYWORDS = (
    "wail, moan",
    "groan",
    "screaming",
    "gasp",
    "pant",
    "explosion",
    "boom",
)
THRESHOLD = 0.38


def load_labels():
    if os.path.exists(TXT_PATH):
        with open(TXT_PATH, "r", encoding="utf-8") as f:
            return [line.strip() for line in f if line.strip()]

    if os.path.exists(CSV_PATH):
        with open(CSV_PATH, "r", encoding="utf-8") as f:
            reader = csv.reader(f)
            next(reader, None)
            return [row[2].strip() if len(row) >= 3 else row[-1].strip() for row in reader if row]

    if zipfile.is_zipfile(MODEL_PATH):
        with zipfile.ZipFile(MODEL_PATH, "r") as zf:
            names = zf.namelist()
            txt_name = next((n for n in names if n.endswith(".txt")), None)
            if txt_name:
                raw_txt = zf.read(txt_name).decode("utf-8", errors="ignore")
                return [line.strip() for line in raw_txt.splitlines() if line.strip()]
            csv_name = next((n for n in names if n.endswith(".csv")), None)
            if csv_name:
                raw_csv = zf.read(csv_name).decode("utf-8", errors="ignore")
                reader = csv.reader(io.StringIO(raw_csv))
                next(reader, None)
                return [row[2].strip() if len(row) >= 3 else row[-1].strip() for row in reader if row]
    return []


def main():
    if len(sys.argv) < 2 or not os.path.exists(MODEL_PATH):
        print(json.dumps({"trapped": False}))
        return

    pcm_path = sys.argv[1]
    waveform = np.fromfile(pcm_path, dtype=np.int16).astype(np.float32) / 32768.0
    if waveform.size < 8000:
        print(json.dumps({"trapped": False}))
        return

    labels = load_labels()
    interpreter = Interpreter(model_path=MODEL_PATH, num_threads=2)
    in_detail = interpreter.get_input_details()[0]
    out_detail = interpreter.get_output_details()[0]
    in_shape = list(in_detail["shape"])

    if len(in_shape) == 1 and in_shape[0] <= 1:
        interpreter.resize_tensor_input(in_detail["index"], [waveform.size])
        interpreter.allocate_tensors()
        interpreter.set_tensor(in_detail["index"], waveform)
        interpreter.invoke()
        scores = interpreter.get_tensor(out_detail["index"])
    else:
        interpreter.allocate_tensors()
        win_size = 15600
        hop_size = 7680
        if waveform.size < win_size:
            waveform = np.pad(waveform, (0, win_size - waveform.size))
        frames = []
        for start in range(0, max(1, waveform.size - win_size + 1), hop_size):
            chunk = waveform[start : start + win_size]
            if chunk.size < win_size:
                chunk = np.pad(chunk, (0, win_size - chunk.size))
            tensor_in = chunk.reshape(in_shape) if len(in_shape) > 1 else chunk
            interpreter.set_tensor(in_detail["index"], tensor_in)
            interpreter.invoke()
            out = interpreter.get_tensor(out_detail["index"])
            frames.append(out[0] if out.ndim > 1 else out)
        scores = np.vstack(frames)

    max_per_class = np.max(scores, axis=0)
    best_trap = None

    for idx, score in enumerate(max_per_class):
        if score < THRESHOLD:
            continue
        name = labels[idx] if idx < len(labels) else f"class_{idx}"
        lower_name = name.lower()
        if any(k in lower_name for k in TRAP_KEYWORDS):
            if best_trap is None or score > best_trap[1]:
                best_trap = (name, float(score))

    if best_trap:
        print(json.dumps({
            "trapped": True,
            "label": best_trap[0],
            "score": round(best_trap[1], 3)
        }))
    else:
        top_idx = int(np.argmax(max_per_class))
        top_name = labels[top_idx] if top_idx < len(labels) else f"class_{top_idx}"
        print(json.dumps({
            "trapped": False,
            "label": top_name,
            "score": round(float(max_per_class[top_idx]), 3)
        }))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(json.dumps({"trapped": False, "error": str(e)}))
