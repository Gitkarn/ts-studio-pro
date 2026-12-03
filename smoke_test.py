"""서버가 떠 있는 상태에서 실행: python smoke_test.py [http://127.0.0.1:8000]"""
import json
import sys
import tempfile
import urllib.request
import uuid
from pathlib import Path

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8000"


def call(method, path, body=None, raw=None, headers=None):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    h = headers or ({"Content-Type": "application/json"} if body is not None else {})
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=h)
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read())


def upload(name, content: bytes):
    b = uuid.uuid4().hex
    raw = (f"--{b}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"{name}\"\r\n"
           f"Content-Type: application/octet-stream\r\n\r\n").encode() + content + f"\r\n--{b}--\r\n".encode()
    return call("POST", "/api/datasets/upload", raw=raw, headers={"Content-Type": f"multipart/form-data; boundary={b}"})


def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg)
    if not cond:
        sys.exit(1)


# 1. 샘플 Parquet 2개
a, b = call("POST", "/api/datasets/sample?rows=20000")["datasets"]
check(a["row_count"] == 20000 and a["x_col"] == "timestamp", f"sample parquet 등록 (x_col={a['x_col']})")
specs = [{"dataset_id": a["id"], "column": "temp_c"}, {"dataset_id": b["id"], "column": "power_w"}]

# 2. 시계열 (M4 다운샘플 + 줌 범위)
r = call("POST", "/api/query/timeseries", {"series": specs, "anomaly_enabled": True})["series"][0]
check(r["total_points"] == 20000 and r["returned_points"] <= 4000, f"M4 다운샘플 {r['total_points']} -> {r['returned_points']}")
check(r["anomaly_total"] > 0, f"이상치 탐지 {r['anomaly_total']}건")
lo, hi = r["x"][0], r["x"][0] + 600_000  # 첫 10분
z = call("POST", "/api/query/timeseries", {"series": specs[:1], "x_min": lo, "x_max": hi})["series"][0]
check(z["total_points"] == 601 and z["returned_points"] == 601, f"줌 구간 원본 조회 {z['returned_points']}pts")

# 3. 분포 / 상관 / FFT / 미리보기
check(len(call("POST", "/api/query/distribution", {"series": specs})["distributions"]) == 2, "distribution")
corr = call("POST", "/api/query/correlation", {"series": specs})
check(len(corr["matrix"]) == 2, f"correlation (ASOF) r={corr['matrix'][0][1]}")
fft = call("POST", "/api/query/fft", {"series": specs[:1]})["spectra"][0]
check(fft["top_peaks"][0]["period_sec"] > 0, f"fft 1위 주기 {fft['top_peaks'][0]['period_sec']}s")
check(len(call("GET", f"/api/datasets/{a['id']}/preview")["rows"]) == 50, "preview")

# 4. CSV / TSV (문자열 타임스탬프) — 경로 등록 + 업로드
tmp = Path(tempfile.mkdtemp())
rows = [f"2026-01-01 00:00:{i:02d}" for i in range(60)]
(tmp / "t.csv").write_text("ts,val,name\n" + "\n".join(f"{t},{i},x" for i, t in enumerate(rows)) + "\n")
(tmp / "t.tsv").write_text("ts\tval\tname\n" + "\n".join(f"{t}\t{i}\tx" for i, t in enumerate(rows)) + "\n")
for f in ("t.csv", "t.tsv"):
    d = call("POST", "/api/datasets/register-path", {"path": str(tmp / f)})["dataset"]
    check(d["columns"] == ["ts", "val", "name"] and d["x_col"] == "ts" and d["row_count"] == 60, f"{f} 경로 등록 (columns={d['columns']}, x_col={d['x_col']})")
d = upload("up.tsv", (tmp / "t.tsv").read_bytes())["datasets"][0]
check(d["columns"] == ["ts", "val", "name"] and d["x_col"] == "ts", "tsv 업로드")
y = call("POST", "/api/query/timeseries", {"series": [{"dataset_id": d["id"], "column": "val"}]})["series"][0]
check(y["total_points"] == 60, "tsv 시계열 조회")

# 5. v0.2: 버전, 상관관계 구간 반영, 같은 이름 업로드 시 덮어쓰지 않음
check(call("GET", "/api/info")["version"].count(".") == 2, "버전 정보")
c_all = call("POST", "/api/query/correlation", {"series": [{"dataset_id": a["id"], "column": "temp_c"}, {"dataset_id": a["id"], "column": "power_w"}]})["matrix"][0][1]
c_rng = call("POST", "/api/query/correlation", {"series": [{"dataset_id": a["id"], "column": "temp_c"}, {"dataset_id": a["id"], "column": "power_w"}], "x_min": lo, "x_max": hi})["matrix"][0][1]
check(c_all != c_rng, f"상관관계가 구간을 반영 (전체 {c_all} vs 구간 {c_rng})")
d2 = upload("up.tsv", (tmp / "t.tsv").read_bytes())["datasets"][0]
check(d2["name"] != d["name"] and d2["row_count"] == 60, f"같은 이름 업로드 -> {d2['name']}")
print("ALL PASS")
