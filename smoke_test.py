"""서버가 떠 있는 상태에서 실행: python smoke_test.py [http://127.0.0.1:8000]"""
import json
import sys
import tempfile
import urllib.error
import urllib.parse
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
up1 = d
check(d["columns"] == ["ts", "val", "name"] and d["x_col"] == "ts", "tsv 업로드")
y = call("POST", "/api/query/timeseries", {"series": [{"dataset_id": d["id"], "column": "val"}]})["series"][0]
check(y["total_points"] == 60, "tsv 시계열 조회")

# 5. v0.2: 버전, 상관관계 구간 반영, 같은 이름 업로드 시 덮어쓰지 않음
check(call("GET", "/api/info")["version"].count(".") == 2, "버전 정보")
c_all = call("POST", "/api/query/correlation", {"series": [{"dataset_id": a["id"], "column": "temp_c"}, {"dataset_id": a["id"], "column": "power_w"}]})["matrix"][0][1]
c_rng = call("POST", "/api/query/correlation", {"series": [{"dataset_id": a["id"], "column": "temp_c"}, {"dataset_id": a["id"], "column": "power_w"}], "x_min": lo, "x_max": hi})["matrix"][0][1]
check(c_all != c_rng, f"상관관계가 구간을 반영 (전체 {c_all} vs 구간 {c_rng})")
check(upload("up.tsv", (tmp / "t.tsv").read_bytes())["datasets"][0]["id"] == d["id"], "같은 내용 재업로드는 기존 파일·데이터셋 재사용")
d2 = upload("up.tsv", (tmp / "t.tsv").read_bytes() + b"2026-01-01 00:01:00\t60\tx\n")["datasets"][0]
check(d2["name"] != d["name"] and d2["row_count"] == 61, f"같은 이름·다른 내용 업로드 -> {d2['name']} (덮어쓰지 않음)")
check(call("POST", "/api/datasets/register-path", {"path": str(tmp / "t.csv")})["dataset"]["id"].count("_") == 2, "같은 경로 재연결은 기존 데이터셋 재사용, id에 실행 토큰 포함")

# 6. v0.4: 마커 + 시간 맞춤(warp) + 이동/배율
def workload_csv(path, start_day, marks, n=40):
    lines = ["ts,val,note"]
    for i in range(n):
        lines.append(f"2026-0{start_day}-01 00:00:{i:02d},{i},{marks.get(i, '')}")
    path.write_text("\n".join(lines) + "\n")

workload_csv(tmp / "wa.csv", 1, {0: "w1_start", 5: "w1_end", 10: "w2_start", 15: "w2_end"})
workload_csv(tmp / "wb.csv", 2, {0: "w1_start", 6: "w1_end", 11: "w2_start", 17: "w2_end"})
wa = call("POST", "/api/datasets/register-path", {"path": str(tmp / "wa.csv")})["dataset"]
wb = call("POST", "/api/datasets/register-path", {"path": str(tmp / "wb.csv")})["dataset"]
mc = call("GET", f"/api/datasets/{wa['id']}/marker-columns")["columns"]
check(mc and mc[0]["column"] == "note" and mc[0]["count"] == 4 and mc[0]["likely"], f"마커 컬럼 감지 {mc}")
ma = call("GET", f"/api/datasets/{wa['id']}/markers?column=note")["markers"]
mb = call("GET", f"/api/datasets/{wb['id']}/markers?column=note")["markers"]
check([m["label"] for m in ma] == ["w1_start", "w1_end", "w2_start", "w2_end"], "마커 목록(라벨 순서)")
anchors = [{"src": mb[0]["x"], "dst": ma[0]["x"], "keep": False}, {"src": mb[1]["x"], "dst": ma[1]["x"], "keep": True},
           {"src": mb[2]["x"], "dst": ma[2]["x"], "keep": False}, {"src": mb[3]["x"], "dst": ma[3]["x"], "keep": False}]
r = call("POST", "/api/query/timeseries", {"series": [{"dataset_id": wb["id"], "column": "val", "warp": anchors}], "marker_columns": {wb["id"]: "note"}})["series"][0]
check(r["markers"]["x"] == [m["x"] for m in ma], "B의 마커가 A의 마커 위치로 정렬됨 (5초 구간으로 축소, 쉬는 구간 유지)")
check(r["x"] == sorted(r["x"]) and r["total_points"] == 40, "정렬된 X는 단조 증가")
r_in = call("POST", "/api/query/timeseries", {"series": [{"dataset_id": wb["id"], "column": "val", "warp": anchors}], "x_min": ma[0]["x"], "x_max": ma[1]["x"]})["series"][0]
check(r_in["total_points"] == 7 and r_in["x"][-1] == ma[1]["x"], f"정렬된 시간축의 확대 구간 조회 ({r_in['total_points']}pts)")
two = call("POST", "/api/query/timeseries", {"series": [{"dataset_id": wb["id"], "column": "val", "warp": anchors}, {"dataset_id": wb["id"], "column": "val", "warp": anchors}], "marker_columns": {wb["id"]: "note"}})["series"]
check(two[0]["markers"] and two[1]["markers"] is None, "같은 데이터셋·같은 변환이면 마커는 한 번만")
base = call("POST", "/api/query/timeseries", {"series": [{"dataset_id": wa["id"], "column": "val"}]})["series"][0]
mv = call("POST", "/api/query/timeseries", {"series": [{"dataset_id": wa["id"], "column": "val", "xshift": 60000, "yscale": 2, "yoffset": 1}]})["series"][0]
check(mv["x"][0] == base["x"][0] + 60000 and mv["y"][3] == base["y"][3] * 2 + 1, "xshift / yscale / yoffset")
sc = call("POST", "/api/query/timeseries", {"series": [{"dataset_id": wa["id"], "column": "val", "xscale": 2}]})["series"][0]
check(sc["x"][0] == base["x"][0] and sc["x"][-1] - sc["x"][0] == 2 * (base["x"][-1] - base["x"][0]), "xscale은 데이터셋 시작을 기준으로 늘임")
try:
    call("POST", "/api/query/timeseries", {"series": [{"dataset_id": wa["id"], "column": "val", "xscale": 0}]}); check(False, "xscale=0 거부")
except urllib.error.HTTPError as e:
    check(e.code == 422, "xscale=0 거부(422)")
c1 = call("POST", "/api/query/correlation", {"series": [{"dataset_id": wa["id"], "column": "val"}, {"dataset_id": wb["id"], "column": "val", "warp": anchors}]})
check(c1["matrix"][0][1] is not None, "상관관계가 변환된 시간축을 사용")

# 7. 파생 컬럼
d = call("POST", f"/api/datasets/{wa['id']}/derived", {"name": "val2", "kind": "expr", "expr": "val * 2 + 1"})["dataset"]
check("val2" in d["columns"] and "val2" in d["numeric_cols"], "수식 파생 컬럼")
call("POST", f"/api/datasets/{wa['id']}/derived", {"name": "val_ma", "kind": "ma", "a": "val", "window": 5})
call("POST", f"/api/datasets/{wa['id']}/derived", {"name": "val_d", "kind": "delta", "a": "val"})
y = call("POST", "/api/query/timeseries", {"series": [{"dataset_id": wa["id"], "column": c} for c in ("val2", "val_ma", "val_d")]})["series"]
check(y[0]["y"][3] == 7 and abs(y[1]["y"][4] - 2.0) < 1e-9 and y[2]["y"][5] == 1, "ma/delta/expr 값이 맞음")
for bad in ({"name": "x1", "kind": "expr", "expr": "read_csv('/etc/passwd')"}, {"name": "x1", "kind": "expr", "expr": "val; DROP VIEW v_x"}, {"name": "val", "kind": "diff", "a": "val", "b": "val"}):
    try:
        call("POST", f"/api/datasets/{wa['id']}/derived", bad); check(False, f"거부되어야 함 {bad['kind']}")
    except urllib.error.HTTPError as e:
        check(e.code == 400, f"위험/중복 수식 거부 ({bad['name']})")
check(len(call("GET", "/api/datasets")["datasets"]) >= 1 and call("DELETE", f"/api/datasets/{wa['id']}/derived/val_ma") is not None, "파생 컬럼 삭제")

# 8. 내보내기 / 파일 탐색 / Parquet 변환
req = urllib.request.Request(BASE + "/api/export/csv", data=json.dumps({"series": [{"dataset_id": wb["id"], "column": "val", "warp": anchors}]}).encode(), headers={"Content-Type": "application/json"}, method="POST")
txt = urllib.request.urlopen(req).read().decode().splitlines()
check(txt[0] == "dataset,series,x,value" and len(txt) == 41, f"CSV 내보내기 {len(txt) - 1}행")
fs = call("GET", "/api/fs/list?path=" + urllib.parse.quote(str(tmp)))
check({e["name"] for e in fs["entries"]} >= {"wa.csv", "wb.csv", "t.csv", "t.tsv"} and fs["parent"], "폴더 탐색")
conv = call("POST", f"/api/datasets/{wa['id']}/to-parquet")
check(conv["replaced"] == wa["id"] and conv["dataset"]["format"] == "PARQUET" and "val2" in conv["dataset"]["columns"] and conv["dataset"]["row_count"] == 40, "CSV -> Parquet 변환(파생 컬럼 유지)")
check(all(d["id"] != wa["id"] for d in call("GET", "/api/datasets")["datasets"]), "원본 CSV 데이터셋은 목록에서 교체됨")

# 9. v0.4.5: nan/inf, 날짜·시각 분리 컬럼, 계산 불가 상관, 외부 출처 차단
(tmp / "nan.csv").write_text("ts,v,w\n" + "".join(f"2026-01-01 00:{i // 60:02d}:{i % 60:02d},{'nan' if i == 7 else 'inf' if i == 9 else i},{i % 5}\n" for i in range(200)))
nd = call("POST", "/api/datasets/register-path", {"path": str(tmp / "nan.csv")})["dataset"]
ns = [{"dataset_id": nd["id"], "column": "v"}, {"dataset_id": nd["id"], "column": "w"}]
check(call("POST", "/api/query/timeseries", {"series": ns})["series"][0]["total_points"] == 198, "nan/inf 행은 빈 값으로 제외 (시계열)")
check(len(call("POST", "/api/query/distribution", {"series": ns})["distributions"]) == 2, "nan/inf 분포")
check(len(call("POST", "/api/query/fft", {"series": ns})["spectra"]) == 2, "nan/inf FFT")
check(call("POST", "/api/query/correlation", {"series": [ns[0], {**ns[0], "xshift": 1e12}]})["matrix"][0][1] is None, "겹치는 구간이 없으면 상관 None")
(tmp / "split.csv").write_text("date,time,val\n" + "".join(f"2026-01-01,{i // 3600:02d}:{i // 60 % 60:02d}:{i % 60:02d},{i}\n" for i in range(5000)))
sd = call("POST", "/api/datasets/register-path", {"path": str(tmp / "split.csv")})["dataset"]
check(sd["x_col"] == "date_time" and sd["x_type"] == "datetime", f"날짜·시각 컬럼을 합쳐 X로 사용 (x_col={sd['x_col']})")
r = call("POST", "/api/query/timeseries", {"series": [{"dataset_id": sd["id"], "column": "val"}], "max_buckets": 100})["series"][0]
check(r["total_points"] == 5000 and r["x"][-1] - r["x"][0] == 4999_000, "합친 X는 초 단위로 증가")
call("PATCH", f"/api/datasets/{sd['id']}/xaxis", {"x_col": "date"})
r = call("POST", "/api/query/timeseries", {"series": [{"dataset_id": sd["id"], "column": "val"}], "max_buckets": 100})["series"][0]
check(r["returned_points"] <= 400, f"X 값이 하나뿐이어도 전부 보내지 않음 ({r['returned_points']}pts)")
call("PATCH", f"/api/datasets/{sd['id']}/xaxis", {"x_col": "time"})
r = call("POST", "/api/query/timeseries", {"series": [{"dataset_id": sd["id"], "column": "val"}]})["series"][0]
check(r["total_points"] == 5000 and r["x"][0] == 0, "TIME 컬럼을 X로 사용")
(tmp / "num.csv").write_text("time,v\n" + "".join(f"{i * 0.5},{i}\n" for i in range(100)))
check(call("POST", "/api/datasets/register-path", {"path": str(tmp / "num.csv")})["dataset"]["x_col"] == "time", "숫자 time 컬럼을 X로 자동 선택")
for hdr in ({"Host": "attacker.example"}, {"Origin": "http://attacker.example"}):
    try:
        call("POST", "/api/datasets/sample?rows=1000", headers=hdr); check(False, f"외부 요청 차단 {hdr}")
    except urllib.error.HTTPError as e:
        check(e.code == 403, f"외부 요청 차단 {hdr} -> 403")

# 10. 업로드·변환으로 만든 사본은 연결 해제 때 지운다 (원본 경로 파일은 그대로)
uploads = Path(__file__).resolve().parent / "data_uploads"
for ds_ in (up1, d2, conv["dataset"]):
    name = ds_["name"]
    check(call("DELETE", f"/api/datasets/{ds_['id']}")["file_removed"] and not (uploads / name).exists(), f"업로드 사본 삭제 {name}")
check(not call("DELETE", f"/api/datasets/{nd['id']}")["file_removed"] and (tmp / "nan.csv").exists(), "경로로 연결한 원본은 지우지 않음")
print("ALL PASS")
