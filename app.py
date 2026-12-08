import filecmp
import glob
import math
import uuid
from bisect import bisect_right
import os
import re
import shutil
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional
from urllib.parse import urlsplit

import duckdb
import numpy as np
from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from starlette.background import BackgroundTask
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

# ==============================================================================
# Application & DuckDB Initialization
# ==============================================================================
BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
UPLOAD_DIR = BASE_DIR / "data_uploads"
TEMP_DIR = Path(tempfile.gettempdir()) / "ts_studio_duckdb_tmp"

STATIC_DIR.mkdir(parents=True, exist_ok=True)
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
TEMP_DIR.mkdir(parents=True, exist_ok=True)

APP_VERSION = "0.4.5"
app = FastAPI(title="TS Studio Pro — High-Performance Time-Series Engine", version=APP_VERSION)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")
LOCAL_HOSTS = {"127.0.0.1", "localhost"}


@app.middleware("http")
async def local_only(request, call_next):
    """DNS 리바인딩과 다른 사이트에서 보낸 요청을 막는다: Host와 (있으면) Origin이 이 PC여야 한다."""
    origin = request.headers.get("origin")
    if request.url.hostname not in LOCAL_HOSTS or (origin and urlsplit(origin).hostname not in LOCAL_HOSTS):
        return JSONResponse({"detail": "이 PC(127.0.0.1/localhost)에서 연 페이지의 요청만 받습니다."}, status_code=403)
    return await call_next(request)

# DuckDB persistent in-memory connection with Out-of-Core spill support
con = duckdb.connect(database=":memory:")
con.execute(f"SET temp_directory='{str(TEMP_DIR).replace(chr(92), '/')}'")
con.execute(f"SET threads={max(2, os.cpu_count() or 4)}")

# Registry of loaded datasets (metadata only — data remains on disk!)
DATASETS: Dict[str, Dict[str, Any]] = {}
DATASET_COUNTER = 0
RUN_ID = uuid.uuid4().hex[:6]   # 서버를 다시 켜도 예전 탭의 id가 다른 파일을 가리키지 않게 한다
INTERNAL: Dict[str, Dict[str, Any]] = {}   # 데이터셋별 비공개 상태: reader_sql, 파생 컬럼 SQL, 캐시

NUMERIC_TYPE_PREFIXES = (
    "TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT",
    "UTINYINT", "USMALLINT", "UINTEGER", "UBIGINT",
    "FLOAT", "DOUBLE", "DECIMAL", "REAL", "INT"
)
TIME_TYPE_PREFIXES = ("TIMESTAMP", "DATE", "TIME")
NUMERIC_TIME_NAMES = {"time", "timestamp", "elapsed", "t", "time_s", "time_ms", "seconds", "sec"}
TIME_NAME_REGEX = re.compile(r"(time|date|ts|timestamp|datetime|created|epoch|dt|일시|시간|날짜)", re.I)


# ==============================================================================
# Helper Functions
# ==============================================================================
def q_ident(name: str) -> str:
    """Safely quotes a DuckDB SQL identifier."""
    return '"' + name.replace('"', '""') + '"'


def q_str(val: str) -> str:
    """Safely quotes a SQL string literal."""
    return "'" + val.replace("'", "''") + "'"


def normalize_duckdb_path(path_str: str) -> str:
    return path_str.replace("\\", "/")


def classify_duckdb_type(dtype: str) -> str:
    up = dtype.upper()
    if any(up.startswith(p) for p in TIME_TYPE_PREFIXES):
        return "datetime"
    if any(up.startswith(p) for p in NUMERIC_TYPE_PREFIXES):
        return "numeric"
    return "string"


def get_x_expression(ds: Dict[str, Any]) -> str:
    """Returns a DuckDB SQL expression that yields a numeric X coordinate (epoch ms for datetime)."""
    x_col = ds["x_col"]
    x_type = ds["x_type"]
    if x_col == "__index__":
        return "__row_idx"
    col_q = q_ident(x_col)
    if x_type == "datetime":
        raw_dtype = ds["raw_types"].get(x_col, "").upper()
        if raw_dtype.startswith("TIME") and not raw_dtype.startswith("TIMESTAMP"):
            return f"epoch_ms(DATE '1970-01-01' + {col_q})"   # TIME은 TIMESTAMP로 바로 바뀌지 않는다
        if any(raw_dtype.startswith(p) for p in TIME_TYPE_PREFIXES):
            return f"epoch_ms(CAST({col_q} AS TIMESTAMP))"
        return f"epoch_ms(TRY_CAST({col_q} AS TIMESTAMP))"
    return finite_double(col_q)


def finite_double(expr: str) -> str:
    """nan/inf는 JSON으로 보낼 수 없고 통계를 깨뜨리므로 빈 값으로 본다."""
    return f"(CASE WHEN isfinite(TRY_CAST({expr} AS DOUBLE)) THEN TRY_CAST({expr} AS DOUBLE) END)"


def build_views(ds: Dict[str, Any]) -> None:
    """reader → 파생 컬럼 층 → (X가 인덱스일 때만) 행 번호. row_number() OVER ()는 전체 파일을 물리화하므로 필요할 때만 만든다."""
    vid, meta, cur = ds["id"], INTERNAL[ds["id"]], con.cursor()
    cur.execute(f"CREATE OR REPLACE VIEW b_{vid} AS SELECT *{meta.get('combo', '')} FROM {meta['reader_sql']}")
    sql = f"SELECT * FROM b_{vid}"
    for d in meta["derived"]:
        sql = f"SELECT *, {d['sql']} AS {q_ident(d['name'])} FROM ({sql})"
    cur.execute(f"CREATE OR REPLACE VIEW v_{vid} AS {sql}")
    if ds.get("x_col") == "__index__":
        cur.execute(f"CREATE OR REPLACE VIEW vi_{vid} AS SELECT (row_number() OVER () - 1) AS __row_idx, * FROM v_{vid}")
        ds["view_name"] = f"vi_{vid}"
    else:
        ds["view_name"] = f"v_{vid}"
    ds["derived"] = [{k: v for k, v in d.items() if k != "sql"} for d in meta["derived"]]


def describe_into(ds: Dict[str, Any]) -> Optional[str]:
    """v_ 뷰의 스키마로 columns/타입을 다시 채운다. 가장 그럴듯한 시간 컬럼 이름을 돌려준다."""
    view = f"v_{ds['id']}"
    columns: List[str] = []
    col_types: Dict[str, str] = {}
    raw_types: Dict[str, str] = {}
    numeric_cols: List[str] = []
    best_time_col: Optional[str] = None
    best_score = 0

    for col_name, col_dtype, *_ in con.cursor().execute(f"DESCRIBE {view}").fetchall():
        columns.append(col_name)
        raw_types[col_name] = col_dtype
        ctype = classify_duckdb_type(col_dtype)

        # If string column has timestamp-like name, probe 20 rows to check castability
        if ctype == "string" and TIME_NAME_REGEX.search(col_name):
            probe = con.cursor().execute(
                f"SELECT COUNT(TRY_CAST({q_ident(col_name)} AS TIMESTAMP)) FROM (SELECT {q_ident(col_name)} FROM {view} LIMIT 20)"
            ).fetchone()[0]
            if probe > 0:
                ctype = "datetime"

        col_types[col_name] = ctype
        if ctype == "numeric":
            numeric_cols.append(col_name)
        # X 후보 점수: 시간 이름(+2), 날짜만/시각만이 아닌 시각(+2), 숫자는 이름이 정확히 시간일 때만(1)
        if ctype == "datetime":
            up = col_dtype.upper()
            score = 1 + (2 if TIME_NAME_REGEX.search(col_name) else 0) + (0 if up.startswith(("DATE", "TIME")) and not up.startswith("TIMESTAMP") else 2)
        else:
            score = 1 if ctype == "numeric" and col_name.lower() in NUMERIC_TIME_NAMES else 0
        if score > best_score:
            best_score, best_time_col = score, col_name

    ds.update(columns=columns, col_types=col_types, raw_types=raw_types, numeric_cols=numeric_cols)
    return best_time_col


def date_time_combo(ds: Dict[str, Any]) -> str:
    """날짜(DATE)와 시각(TIME)이 다른 컬럼이면 둘을 합친 TIMESTAMP 컬럼을 base 뷰에 더한다(로거 CSV에 흔함)."""
    rt = ds["raw_types"]
    d = next((c for c in ds["columns"] if rt[c].upper() == "DATE"), None)
    t = next((c for c in ds["columns"] if rt[c].upper() == "TIME"), None)
    name = f"{d}_{t}"
    if not d or not t or name in ds["columns"]:
        return ""
    return f", ({q_ident(d)} + {q_ident(t)}) AS {q_ident(name)}"


def register_dataset_view(display_name: str, file_path: str, fmt: str) -> Dict[str, Any]:
    global DATASET_COUNTER
    norm_path = normalize_duckdb_path(file_path)
    for ds in DATASETS.values():
        if ds["path"] == norm_path:   # 이미 연결된 파일은 새로 만들지 않고, 파일이 바뀌었을 수 있으니 스키마·행 수만 다시 읽는다
            try:
                describe_into(ds)
                if ds["x_col"] not in ds["columns"] + ["__index__"]:
                    ds["x_col"], ds["x_type"] = "__index__", "index"
                build_views(ds)
                ds["row_count"] = int(con.cursor().execute(f"SELECT COUNT(*) FROM v_{ds['id']}").fetchone()[0])
                INTERNAL[ds["id"]]["minx"] = {}
            except Exception as exc:
                raise HTTPException(status_code=400, detail=f"파일이 바뀌어 다시 읽을 수 없습니다. 연결 해제 후 다시 연결해 주세요 ({display_name}): {exc}")
            return ds
    DATASET_COUNTER += 1
    ds_id = f"ds_{RUN_ID}_{DATASET_COUNTER}"

    if fmt == "PARQUET":
        reader_sql = f"read_parquet({q_str(norm_path)}, union_by_name=true)"
    else:
        reader_sql = f"read_csv_auto({q_str(norm_path)}, ignore_errors=true, sample_size=20480)"

    INTERNAL[ds_id] = {"reader_sql": reader_sql, "derived": [], "minx": {}}
    ds_meta: Dict[str, Any] = {"id": ds_id, "name": display_name, "path": norm_path, "format": fmt, "x_col": ""}
    try:
        build_views(ds_meta)
        best_time_col = describe_into(ds_meta)
        combo = date_time_combo(ds_meta)
        if combo:
            INTERNAL[ds_id]["combo"] = combo
            build_views(ds_meta)
            best_time_col = describe_into(ds_meta)
        ds_meta["row_count"] = int(con.cursor().execute(f"SELECT COUNT(*) FROM v_{ds_id}").fetchone()[0])
    except Exception as exc:
        INTERNAL.pop(ds_id, None)
        raise HTTPException(status_code=400, detail=f"파일 등록 실패 ({display_name}): {exc}")

    ds_meta["x_col"] = best_time_col or "__index__"
    ds_meta["x_type"] = ds_meta["col_types"][best_time_col] if best_time_col else "index"
    build_views(ds_meta)   # X가 인덱스면 행 번호 뷰를 이때 만든다
    DATASETS[ds_id] = ds_meta
    return ds_meta


# ==============================================================================
# 시리즈 변환: 마커 기반 구간 시간 정렬(warp) + 이동/배율
#   x' = pivot + (warp(x) - pivot) * xscale + xshift      y' = y * yscale + yoffset
#   warp는 (raw_lo, out_lo, slope) 구간 목록 하나에서 SQL CASE와 Python 함수를 모두 만든다.
# ==============================================================================
def build_warp_segments(anchors: List[Dict[str, Any]]) -> List[tuple]:
    """앵커(src=대상 원본 시각, dst=기준 시각, keep=이 앵커 다음 구간 길이를 보존)로 누적 구간 목록을 만든다.
    왼쪽에서 오른쪽으로 누적하므로 연속이고 단조 증가한다. keep 구간은 기울기 1(쉬는 구간), 아니면 기준 구간 길이에 맞춘다."""
    if not anchors:
        return []
    a = sorted(anchors, key=lambda t: t["src"])
    for p, q in zip(a, a[1:]):
        if q["src"] <= p["src"]:
            raise HTTPException(status_code=400, detail="시간 맞춤: 같은 위치의 마커가 두 번 선택되었습니다.")
        if not p["keep"] and q["dst"] <= p["dst"]:
            raise HTTPException(status_code=400, detail="시간 맞춤: 기준 마커의 순서가 대상과 달라 구간 길이가 0 이하가 됩니다.")
    segs: List[tuple] = []
    out = float(a[0]["dst"])
    for i, p in enumerate(a):
        if i + 1 < len(a):
            q = a[i + 1]
            src_len = float(q["src"]) - float(p["src"])
            out_len = src_len if p["keep"] else float(q["dst"]) - float(p["dst"])
            segs.append((float(p["src"]), out, out_len / src_len))
            out += out_len
        else:
            segs.append((float(p["src"]), out, 1.0))
    return segs


def warp_fwd(x: float, segs: List[tuple]) -> float:
    if not segs:
        return x
    if x < segs[0][0]:
        return segs[0][1] + (x - segs[0][0])
    lo, out, k = segs[bisect_right([s[0] for s in segs], x) - 1]
    return out + (x - lo) * k


def warp_inv(y: float, segs: List[tuple]) -> float:
    if not segs:
        return y
    if y < segs[0][1]:
        return segs[0][0] + (y - segs[0][1])
    lo, out, k = segs[bisect_right([s[1] for s in segs], y) - 1]
    return lo + (y - out) / k


def warp_sql(xe: str, segs: List[tuple]) -> str:
    whens = [f"WHEN {xe} < {segs[0][0]!r} THEN {segs[0][1]!r} + ({xe} - {segs[0][0]!r})"]
    for i, (lo, out, k) in enumerate(segs):
        expr = f"{out!r} + ({xe} - {lo!r}) * {k!r}"
        if i + 1 < len(segs):
            whens.append(f"WHEN {xe} < {segs[i + 1][0]!r} THEN {expr}")
        else:
            return f"(CASE {' '.join(whens)} ELSE {expr} END)"
    return ""


class XForm:
    """시리즈 하나의 X/Y 변환. 단조 증가라서 확대 구간을 원본 X로 되돌려 WHERE에 쓸 수 있다(파티션 가지치기 유지)."""

    def __init__(self, ds: Dict[str, Any], spec: "SeriesSpec"):
        self.segs = build_warp_segments([a.model_dump() for a in (spec.warp or [])])
        self.xs, self.xsh, self.ys, self.yo = spec.xscale, spec.xshift, spec.yscale, spec.yoffset
        self.x_identity = not self.segs and self.xs == 1.0 and self.xsh == 0.0
        self.y_identity = self.ys == 1.0 and self.yo == 0.0
        self.pivot = 0.0
        if self.xs != 1.0:
            self.pivot = warp_fwd(dataset_min_x(ds), self.segs)

    def fwd(self, x: float) -> float:
        return self.pivot + (warp_fwd(x, self.segs) - self.pivot) * self.xs + self.xsh

    def inv(self, x: float) -> float:
        return warp_inv(self.pivot + (x - self.xsh - self.pivot) / self.xs, self.segs)

    def x_sql(self, xr: str) -> str:
        if self.x_identity:
            return xr
        w = warp_sql(xr, self.segs) if self.segs else xr
        return f"({self.pivot!r} + ({w} - {self.pivot!r}) * {self.xs!r} + {self.xsh!r})"

    def y_sql(self, column: str) -> str:
        y = finite_double(q_ident(column))
        return y if self.y_identity else f"({y} * {self.ys!r} + {self.yo!r})"

    def range_parts(self, xr: str, x_min: Optional[float], x_max: Optional[float]) -> List[str]:
        parts = []
        if x_min is not None:
            parts.append(f"{xr} >= {self.inv(float(x_min))!r}")
        if x_max is not None:
            parts.append(f"{xr} <= {self.inv(float(x_max))!r}")
        return parts


def dataset_min_x(ds: Dict[str, Any]) -> float:
    cache = INTERNAL[ds["id"]]["minx"]
    if ds["x_col"] not in cache:
        v = con.cursor().execute(f"SELECT MIN({get_x_expression(ds)}) FROM {ds['view_name']}").fetchone()[0]
        cache[ds["x_col"]] = float(v) if v is not None else 0.0
    return cache[ds["x_col"]]


def fetch_markers(ds: Dict[str, Any], column: str, limit: int = 5000, where_extra: str = "TRUE") -> List[tuple]:
    """주석(마커) 컬럼에 값이 있는 행: [(원본 x, 문자열)]"""
    xr = get_x_expression(ds)
    c = f"TRIM(CAST({q_ident(column)} AS VARCHAR))"
    return con.cursor().execute(
        f"SELECT {xr} AS x, {c} AS label FROM {ds['view_name']} "
        f"WHERE {xr} IS NOT NULL AND {c} <> '' AND {where_extra} ORDER BY x LIMIT {int(limit)}"
    ).fetchall()


def safe_float(val: Any) -> Optional[float]:
    if val is None:
        return None
    f = float(val)
    return f if math.isfinite(f) else None


# ==============================================================================
# Pydantic Request Models
# ==============================================================================
class LocalPathRequest(BaseModel):
    path: str = Field(..., description="로컬 파일 경로 또는 글롭 패턴 (예: D:/data/*.parquet)")


class XAxisUpdateRequest(BaseModel):
    x_col: str


class WarpAnchor(BaseModel):
    src: float = Field(allow_inf_nan=False)   # 대상 데이터셋의 원본 X
    dst: float = Field(allow_inf_nan=False)   # 기준(맞출 대상) X
    keep: bool = False                        # True면 이 앵커 다음 구간은 길이를 보존(쉬는 구간)


class SeriesSpec(BaseModel):
    dataset_id: str
    column: str
    xshift: float = Field(default=0.0, allow_inf_nan=False)
    xscale: float = Field(default=1.0, gt=0, allow_inf_nan=False)
    yscale: float = Field(default=1.0, allow_inf_nan=False)
    yoffset: float = Field(default=0.0, allow_inf_nan=False)
    warp: Optional[List[WarpAnchor]] = Field(default=None, max_length=400)


class TimeSeriesQueryRequest(BaseModel):
    series: List[SeriesSpec]
    x_min: Optional[float] = None  # epoch ms (datetime) or numeric value
    x_max: Optional[float] = None
    max_buckets: int = Field(default=1000, ge=100, le=5000)
    normalization: Literal["raw", "minmax", "zscore"] = "raw"
    smoothing: Literal["none", "sma", "ema"] = "none"
    smoothing_window: int = Field(default=10, ge=2, le=500)
    anomaly_enabled: bool = False
    anomaly_method: Literal["zscore", "iqr"] = "zscore"
    anomaly_threshold: float = Field(default=3.0, ge=1.0, le=10.0)
    marker_columns: Dict[str, str] = {}   # dataset_id -> 마커(주석) 컬럼


class MultiSeriesRequest(BaseModel):
    series: List[SeriesSpec]
    x_min: Optional[float] = None
    x_max: Optional[float] = None
    bins: int = Field(default=50, ge=10, le=200)


class FFTRequest(BaseModel):
    series: List[SeriesSpec]
    x_min: Optional[float] = None
    x_max: Optional[float] = None
    window: Literal["hann", "hamming", "none"] = "hann"
    remove_mean: bool = True
    max_samples: int = Field(default=16384, ge=64, le=65536)


# ==============================================================================
# API Endpoints: Static UI & Dataset Management
# ==============================================================================
@app.get("/")
def serve_index():
    index_path = STATIC_DIR / "index.html"
    if not index_path.exists():
        raise HTTPException(status_code=404, detail="static/index.html 파일이 없습니다.")
    return FileResponse(str(index_path), headers={"Cache-Control": "no-cache"})


@app.get("/api/info")
def app_info():
    return {"version": APP_VERSION}


@app.get("/api/datasets")
def list_datasets():
    return {"datasets": list(DATASETS.values())}


@app.post("/api/datasets/register-path")
def register_local_path(req: LocalPathRequest):
    raw_path = req.path.strip().strip('"').strip("'")
    if not raw_path:
        raise HTTPException(status_code=400, detail="경로를 입력해 주세요.")

    # Check if glob pattern or single file
    matched = glob.glob(raw_path)
    if not matched:
        raise HTTPException(status_code=404, detail=f"경로를 찾을 수 없습니다: {raw_path}")

    # Determine format from first matched file
    first_lower = matched[0].lower()
    if first_lower.endswith((".parquet", ".pq")):
        fmt = "PARQUET"
    elif first_lower.endswith((".csv", ".tsv", ".tab", ".txt")):
        fmt = "CSV"
    else:
        raise HTTPException(status_code=400, detail="CSV, TSV, Parquet 파일만 지원합니다.")

    # If multiple files matched a wildcard, register them either as a single combined view or individually
    display_name = Path(raw_path).name if len(matched) == 1 else f"{Path(raw_path).name} ({len(matched)} files)"
    meta = register_dataset_view(display_name, raw_path, fmt)
    return {"dataset": meta}


@app.post("/api/datasets/upload")
def upload_files(files: List[UploadFile] = File(...)):
    registered = []
    for up in files:
        fname = Path(up.filename or "uploaded.csv").name
        lower = fname.lower()
        if lower.endswith((".parquet", ".pq")):
            fmt = "PARQUET"
        elif lower.endswith((".csv", ".tsv", ".tab", ".txt")):
            fmt = "CSV"
        else:
            raise HTTPException(status_code=400, detail=f"지원하지 않는 확장자: {fname}")

        part = UPLOAD_DIR / f".{uuid.uuid4().hex}.part"
        try:
            with part.open("wb") as buffer:
                shutil.copyfileobj(up.file, buffer)
        except Exception:
            part.unlink(missing_ok=True)
            raise
        dest, n = UPLOAD_DIR / fname, 1
        while dest.exists():  # 내용이 같으면 그 파일을 다시 쓰고, 다르면 덮어쓰지 않고 새 이름으로
            if filecmp.cmp(part, dest, shallow=False):
                break
            dest = UPLOAD_DIR / f"{Path(fname).stem}_{n}{Path(fname).suffix}"
            n += 1
        if dest.exists():
            part.unlink()
        else:
            part.rename(dest)

        meta = register_dataset_view(dest.name, str(dest), fmt)
        registered.append(meta)
    return {"datasets": registered}


def write_sample(dest: Path, rows: int, seed: int, wave, period: float, p: tuple, t: tuple, lat: tuple, spikes: tuple, lat_spikes: bool) -> None:
    """합성 텔레메트리 Parquet: p/t/lat = (기준값, 진폭 또는 기울기, 잡음 …)."""
    rng = np.random.default_rng(seed)
    idx = np.arange(rows, dtype=np.float64)
    ts_ms = (1_796_000_000_000 + (idx * 1000)).astype(np.int64)   # 1초 간격
    c1 = wave(2 * np.pi * idx / period)
    c2 = np.sin(2 * np.pi * idx / 600.0)
    power = p[0] + p[1] * c1 + p[2] * c2 + rng.normal(0, p[3], rows)
    temp = t[0] + t[1] * (power - p[0]) + rng.normal(0, t[2], rows)
    latency = np.maximum(lat[0], lat[1] + lat[2] * np.abs(c1) + rng.normal(0, lat[3], rows))
    spike_idx = rng.choice(rows, size=max(spikes[0], rows // spikes[1]), replace=False)   # 드문 이상치
    temp[spike_idx] += rng.uniform(t[3], t[4], size=len(spike_idx))
    if lat_spikes:
        latency[spike_idx] += rng.uniform(30.0, 65.0, size=len(spike_idx))
    con.cursor().execute(
        f"""
        COPY (
            SELECT epoch_ms(ts) AS timestamp, ROUND(tc, 3) AS temp_c, ROUND(pw, 3) AS power_w, ROUND(lt, 3) AS latency_ms
            FROM (SELECT unnest($1) AS ts, unnest($2) AS tc, unnest($3) AS pw, unnest($4) AS lt)
        ) TO {q_str(normalize_duckdb_path(str(dest)))} (FORMAT PARQUET, COMPRESSION ZSTD)
        """,
        [ts_ms.tolist(), temp.tolist(), power.tolist(), latency.tolist()],
    )


@app.post("/api/datasets/sample")
def generate_large_sample(rows: int = Query(default=200_000, ge=1000, le=2_000_000)):
    """Generates two realistic high-row-count Parquet files locally to demonstrate speed."""
    sample_a = UPLOAD_DIR / f"sample_telemetry_A_{rows}.parquet"
    sample_b = UPLOAD_DIR / f"sample_telemetry_B_{rows}.parquet"
    if not sample_a.exists():
        write_sample(sample_a, rows, 42, np.sin, 3600.0, (45.0, 12.0, 4.5, 1.5), (55.0, 0.45, 0.8, 14.0, 24.0), (2.0, 12.0, 3.0, 1.0), (10, 20000), True)
    if not sample_b.exists():
        write_sample(sample_b, rows, 99, np.cos, 2700.0, (36.0, 9.0, 3.2, 1.1), (48.0, 0.40, 0.7, 12.0, 20.0), (1.5, 9.0, 2.2, 0.8), (8, 25000), False)
    ds_a = register_dataset_view(sample_a.name, str(sample_a), "PARQUET")
    ds_b = register_dataset_view(sample_b.name, str(sample_b), "PARQUET")
    return {"datasets": [ds_a, ds_b]}


@app.patch("/api/datasets/{dataset_id}/xaxis")
def update_xaxis(dataset_id: str, req: XAxisUpdateRequest):
    ds = DATASETS.get(dataset_id)
    if not ds:
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")
    if req.x_col != "__index__" and req.x_col not in ds["columns"]:
        raise HTTPException(status_code=400, detail="유효하지 않은 컬럼명입니다.")

    ds["x_col"] = req.x_col
    ds["x_type"] = "index" if req.x_col == "__index__" else ds["col_types"].get(req.x_col, "numeric")
    build_views(ds)
    return {"dataset": ds}


@app.delete("/api/datasets/{dataset_id}")
def delete_dataset(dataset_id: str):
    ds = DATASETS.pop(dataset_id, None)
    if not ds:
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")
    INTERNAL.pop(dataset_id, None)
    for prefix in ("vi_", "v_", "b_"):   # 파생 컬럼 뷰가 b_를 참조하므로 위에서부터 지운다
        try:
            con.cursor().execute(f"DROP VIEW IF EXISTS {prefix}{dataset_id}")
        except Exception:
            pass
    # 업로드·변환으로 이 앱이 만든 사본(data_uploads 안)은 연결 해제와 함께 지운다. 사용자가 경로로 연결한 원본은 건드리지 않는다.
    p = Path(ds["path"])
    removed = p.is_file() and p.resolve().parent == UPLOAD_DIR.resolve()
    if removed:
        p.unlink()
    return {"deleted": dataset_id, "file_removed": removed}


# ==============================================================================
# API Endpoint: Dynamic Zoom M4 Resampling + Stats + Anomalies
# ==============================================================================
@app.post("/api/query/timeseries")
def query_timeseries(req: TimeSeriesQueryRequest):
    results = []
    all_anomalies = []
    marker_sigs = set()   # 같은 데이터셋+같은 변환이면 마커를 한 번만 내려준다(수직선 중복 방지)

    for spec in req.series:
        ds = DATASETS.get(spec.dataset_id)
        if not ds or spec.column not in ds["columns"]:
            continue

        view = ds["view_name"]
        xf = XForm(ds, spec)
        xr = get_x_expression(ds)       # 원본 X (WHERE용)
        x_expr = xf.x_sql(xr)           # 변환된 X (SELECT/버킷용)
        y_expr = xf.y_sql(spec.column)

        where_parts = [f"{xr} IS NOT NULL", f"{y_expr} IS NOT NULL"] + xf.range_parts(xr, req.x_min, req.x_max)
        where_sql = " AND ".join(where_parts)

        markers = None
        mcol = req.marker_columns.get(ds["id"])
        if mcol and mcol in ds["columns"]:
            sig = (ds["id"], spec.model_dump_json(exclude={"column"}))
            if sig not in marker_sigs:
                marker_sigs.add(sig)
                rows_m = fetch_markers(ds, mcol, 2000, " AND ".join(["TRUE"] + xf.range_parts(xr, req.x_min, req.x_max)))
                markers = {"column": mcol, "x": [xf.fwd(float(r[0])) for r in rows_m], "label": [r[1] for r in rows_m]}

        # 1. Compute Summary Statistics & Viewport Bounds in a single DuckDB scan
        stats_row = con.cursor().execute(
            f"""
            SELECT
                COUNT(*) AS cnt,
                MIN({x_expr}) AS min_x,
                MAX({x_expr}) AS max_x,
                AVG({y_expr}) AS mean_y,
                STDDEV_SAMP({y_expr}) AS std_y,
                MIN({y_expr}) AS min_y,
                QUANTILE_CONT({y_expr}, 0.25) AS p25,
                QUANTILE_CONT({y_expr}, 0.50) AS p50,
                QUANTILE_CONT({y_expr}, 0.75) AS p75,
                QUANTILE_CONT({y_expr}, 0.95) AS p95,
                QUANTILE_CONT({y_expr}, 0.99) AS p99,
                MAX({y_expr}) AS max_y
            FROM {view}
            WHERE {where_sql}
            """
        ).fetchone()

        cnt = int(stats_row[0] or 0)
        if cnt == 0:
            results.append({
                "dataset_id": ds["id"],
                "dataset_name": ds["name"],
                "column": spec.column,
                "x_type": ds["x_type"],
                "total_points": 0,
                "returned_points": 0,
                "x": [],
                "y": [],
                "stats": None,
                "anomalies_x": [],
                "anomalies_y": [],
                "markers": markers,
            })
            continue

        min_x, max_x = float(stats_row[1]), float(stats_row[2])
        mean_y = safe_float(stats_row[3]) or 0.0
        std_y = safe_float(stats_row[4]) or 0.0
        min_y = safe_float(stats_row[5]) or 0.0
        p25 = safe_float(stats_row[6]) or 0.0
        p50 = safe_float(stats_row[7]) or 0.0
        p75 = safe_float(stats_row[8]) or 0.0
        p95 = safe_float(stats_row[9]) or 0.0
        p99 = safe_float(stats_row[10]) or 0.0
        max_y = safe_float(stats_row[11]) or 0.0

        # Build normalized Y SQL expression
        if req.normalization == "minmax" and (max_y - min_y) > 0:
            norm_y_sql = f"(({y_expr} - {min_y}) / {max_y - min_y})"
        elif req.normalization == "zscore" and std_y > 0:
            norm_y_sql = f"(({y_expr} - {mean_y}) / {std_y})"
        else:
            norm_y_sql = y_expr

        # 2. Fetch Raw Points if viewport has <= 4 * max_buckets points; otherwise run M4 SQL Aggregation
        xs: List[float] = []
        ys: List[float] = []
        threshold_pts = req.max_buckets * 4

        if cnt <= threshold_pts or max_x == min_x:
            rows_data = con.cursor().execute(
                f"""
                SELECT {x_expr} AS xv, {norm_y_sql} AS yv
                FROM {view}
                WHERE {where_sql}
                ORDER BY xv
                LIMIT {threshold_pts}
                """
            ).fetchall()
            xs = [float(r[0]) for r in rows_data]
            ys = [float(r[1]) for r in rows_data]
        else:
            span = max_x - min_x
            m4_rows = con.cursor().execute(
                f"""
                WITH bucketed AS (
                    SELECT
                        {x_expr} AS xv,
                        {norm_y_sql} AS yv,
                        LEAST(
                            {req.max_buckets - 1},
                            CAST(FLOOR((({x_expr} - {min_x}) / {span}) * {req.max_buckets}) AS BIGINT)
                        ) AS b
                    FROM {view}
                    WHERE {where_sql}
                )
                SELECT
                    MIN(xv) AS first_x, arg_min(yv, xv) AS first_y,
                    arg_min(xv, yv) AS min_x, MIN(yv) AS min_y,
                    arg_max(xv, yv) AS max_x, MAX(yv) AS max_y,
                    MAX(xv) AS last_x,  arg_max(yv, xv) AS last_y
                FROM bucketed
                GROUP BY b
                ORDER BY b
                """
            ).fetchall()

            for fx, fy, mnx, mny, mxx, mxy, lx, ly in m4_rows:
                pts = [(fx, fy), (mnx, mny), (mxx, mxy), (lx, ly)]
                pts.sort(key=lambda t: t[0])
                prev_pt = None
                for px, py in pts:
                    if prev_pt is None or px != prev_pt[0] or py != prev_pt[1]:
                        xs.append(float(px))
                        ys.append(float(py))
                        prev_pt = (px, py)

        # 3. Optional Lightweight Smoothing on Returned Points
        if req.smoothing != "none" and len(ys) >= 2:
            arr = np.asarray(ys, dtype=np.float64)
            w = min(req.smoothing_window, len(arr))
            if req.smoothing == "sma":
                csum = np.cumsum(np.insert(arr, 0, 0.0))
                sm = np.empty_like(arr)
                for i in range(len(arr)):
                    start = max(0, i - w + 1)
                    sm[i] = (csum[i + 1] - csum[start]) / (i - start + 1)
                ys = sm.tolist()
            elif req.smoothing == "ema":
                alpha = 2.0 / (w + 1.0)
                sm = np.empty_like(arr)
                sm[0] = arr[0]
                for i in range(1, len(arr)):
                    sm[i] = alpha * arr[i] + (1.0 - alpha) * sm[i - 1]
                ys = sm.tolist()

        # 4. SQL-Driven Anomaly Detection (Top 300 by severity in current viewport)
        anom_x: List[float] = []
        anom_y: List[float] = []
        anom_count = 0

        if req.anomaly_enabled:
            if req.anomaly_method == "zscore" and std_y > 0:
                score_sql = f"ABS(({y_expr} - {mean_y}) / {std_y})"
                cond_sql = f"{score_sql} >= {req.anomaly_threshold}"
            else:
                iqr = p75 - p25
                if iqr > 0:
                    low = p25 - req.anomaly_threshold * iqr
                    high = p75 + req.anomaly_threshold * iqr
                    score_sql = f"GREATEST(({y_expr} - {p75}) / {iqr}, ({p25} - {y_expr}) / {iqr})"
                    cond_sql = f"({y_expr} < {low} OR {y_expr} > {high})"
                else:
                    cond_sql = "FALSE"
                    score_sql = "0.0"

            anom_count = int(
                con.cursor().execute(f"SELECT COUNT(*) FROM {view} WHERE {where_sql} AND {cond_sql}").fetchone()[0]
            )
            if anom_count > 0:
                anom_rows = con.cursor().execute(
                    f"""
                    SELECT {x_expr} AS xv, {y_expr} AS raw_y, {norm_y_sql} AS plot_y, {score_sql} AS score
                    FROM {view}
                    WHERE {where_sql} AND {cond_sql}
                    ORDER BY score DESC
                    LIMIT 300
                    """
                ).fetchall()
                for ax, raw_y, plot_y, sc in anom_rows:
                    anom_x.append(float(ax))
                    anom_y.append(float(plot_y))
                    all_anomalies.append({
                        "dataset_name": ds["name"],
                        "column": spec.column,
                        "x": float(ax),
                        "x_type": ds["x_type"],
                        "raw_val": safe_float(raw_y),
                        "plot_val": safe_float(plot_y),
                        "score": round(float(sc), 3),
                    })

        results.append({
            "dataset_id": ds["id"],
            "dataset_name": ds["name"],
            "column": spec.column,
            "x_type": ds["x_type"],
            "total_points": cnt,
            "returned_points": len(xs),
            "x": xs,
            "y": ys,
            "anomalies_x": anom_x,
            "anomalies_y": anom_y,
            "markers": markers,
            "anomaly_total": anom_count,
            "stats": {
                "count": cnt,
                "mean": mean_y,
                "std": std_y,
                "min": min_y,
                "p25": p25,
                "p50": p50,
                "p75": p75,
                "p95": p95,
                "p99": p99,
                "max": max_y,
                "anomalies": anom_count,
            },
        })

    all_anomalies.sort(key=lambda r: r["score"], reverse=True)
    return {"series": results, "top_anomalies": all_anomalies[:150]}


# ==============================================================================
# API Endpoint: SQL Histogram & Quantile Boxplot Summary
# ==============================================================================
@app.post("/api/query/distribution")
def query_distribution(req: MultiSeriesRequest):
    out = []
    for spec in req.series:
        ds = DATASETS.get(spec.dataset_id)
        if not ds or spec.column not in ds["columns"]:
            continue
        view = ds["view_name"]
        xf = XForm(ds, spec)
        y_expr = xf.y_sql(spec.column)
        where_sql = " AND ".join([f"{y_expr} IS NOT NULL"] + xf.range_parts(get_x_expression(ds), req.x_min, req.x_max))

        bounds = con.cursor().execute(
            f"""
            SELECT
                MIN({y_expr}), MAX({y_expr}),
                QUANTILE_CONT({y_expr}, 0.25),
                QUANTILE_CONT({y_expr}, 0.50),
                QUANTILE_CONT({y_expr}, 0.75),
                AVG({y_expr}), STDDEV_SAMP({y_expr})
            FROM {view} WHERE {where_sql}
            """
        ).fetchone()

        if bounds[0] is None:
            continue
        ymin, ymax = float(bounds[0]), float(bounds[1])
        span = ymax - ymin

        centers: List[float] = []
        counts: List[int] = []
        if span > 0:
            bin_rows = con.cursor().execute(
                f"""
                SELECT
                    LEAST({req.bins - 1}, CAST(FLOOR((({y_expr} - {ymin}) / {span}) * {req.bins}) AS BIGINT)) AS b,
                    COUNT(*) AS c
                FROM {view}
                WHERE {where_sql}
                GROUP BY b
                ORDER BY b
                """
            ).fetchall()
            bin_map = {int(b): int(c) for b, c in bin_rows}
            step = span / req.bins
            for b in range(req.bins):
                centers.append(ymin + (b + 0.5) * step)
                counts.append(bin_map.get(b, 0))
        else:
            centers = [ymin]
            counts = [1]

        out.append({
            "label": f"{ds['name']} · {spec.column}",
            "centers": centers,
            "counts": counts,
            "box": {
                "min": ymin,
                "q1": safe_float(bounds[2]),
                "median": safe_float(bounds[3]),
                "q3": safe_float(bounds[4]),
                "max": ymax,
                "mean": safe_float(bounds[5]),
                "sd": safe_float(bounds[6]),
            },
        })
    return {"distributions": out}


# ==============================================================================
# API Endpoint: Multi-File Correlation Matrix (DuckDB CORR + ASOF JOIN)
# ==============================================================================
@app.post("/api/query/correlation")
def query_correlation(req: MultiSeriesRequest):
    specs = [s for s in req.series if s.dataset_id in DATASETS and s.column in DATASETS[s.dataset_id]["columns"]]
    n = len(specs)
    labels = [f"{DATASETS[s.dataset_id]['name']} · {s.column}" for s in specs]
    matrix: List[List[Optional[float]]] = [[1.0 if i == j else None for j in range(n)] for i in range(n)]

    for i in range(n):
        for j in range(i + 1, n):
            ds_a, ds_b = DATASETS[specs[i].dataset_id], DATASETS[specs[j].dataset_id]
            fa, fb = XForm(ds_a, specs[i]), XForm(ds_b, specs[j])
            ya, yb = fa.y_sql(specs[i].column), fb.y_sql(specs[j].column)
            xra, xrb = get_x_expression(ds_a), get_x_expression(ds_b)

            if ds_a["id"] == ds_b["id"] and fa.x_identity and fb.x_identity:
                rng = " AND ".join(["TRUE"] + fa.range_parts(xra, req.x_min, req.x_max))
                r_val = con.cursor().execute(f"SELECT CORR({ya}, {yb}) FROM {ds_a['view_name']} WHERE {rng}").fetchone()[0]
            else:
                # 서로 다른 데이터셋(또는 변환이 다른 시리즈)은 변환된 시간축 기준 ASOF JOIN
                ra = " AND ".join(["TRUE"] + fa.range_parts(xra, req.x_min, req.x_max))
                rb = " AND ".join(["TRUE"] + fb.range_parts(xrb, req.x_min, req.x_max))
                r_val = con.cursor().execute(
                    f"""
                    WITH a AS (
                        SELECT {fa.x_sql(xra)} AS x, {ya} AS y FROM {ds_a['view_name']}
                        WHERE {xra} IS NOT NULL AND {ya} IS NOT NULL AND {ra} ORDER BY x
                    ),
                    b AS (
                        SELECT {fb.x_sql(xrb)} AS x, {yb} AS y FROM {ds_b['view_name']}
                        WHERE {xrb} IS NOT NULL AND {yb} IS NOT NULL AND {rb} ORDER BY x
                    )
                    SELECT CORR(a.y, b.y)
                    FROM a ASOF JOIN b ON a.x >= b.x
                    """
                ).fetchone()[0]

            r_clean = round(float(r_val), 4) if r_val is not None and math.isfinite(r_val) else None   # 겹치는 구간이 없거나 값이 일정함
            matrix[i][j] = r_clean
            matrix[j][i] = r_clean

    return {"labels": labels, "matrix": matrix}


# ==============================================================================
# API Endpoint: FFT Spectrum (DuckDB Uniform Sample + NumPy RFFT)
# ==============================================================================
@app.post("/api/query/fft")
def query_fft(req: FFTRequest):
    spectra = []
    for spec in req.series:
        ds = DATASETS.get(spec.dataset_id)
        if not ds or spec.column not in ds["columns"]:
            continue

        view = ds["view_name"]
        xf = XForm(ds, spec)
        xr = get_x_expression(ds)
        x_expr = xf.x_sql(xr)
        y_expr = xf.y_sql(spec.column)
        where_sql = " AND ".join([f"{xr} IS NOT NULL", f"{y_expr} IS NOT NULL"] + xf.range_parts(xr, req.x_min, req.x_max))

        # Fetch evenly strided slice up to max_samples so FFT stays sub-second even on 10M rows
        total = int(con.cursor().execute(f"SELECT COUNT(*) FROM {view} WHERE {where_sql}").fetchone()[0])
        if total < 16:
            continue

        stride = max(1, total // req.max_samples)
        rows = con.cursor().execute(
            f"""
            WITH ordered AS (
                SELECT {x_expr} AS xv, {y_expr} AS yv, row_number() OVER (ORDER BY {x_expr}) AS rn
                FROM {view} WHERE {where_sql}
            )
            SELECT xv, yv FROM ordered
            WHERE (rn - 1) % {stride} = 0
            ORDER BY xv
            LIMIT {req.max_samples}
            """
        ).fetchall()

        if len(rows) < 16:
            continue

        x_arr = np.array([r[0] for r in rows], dtype=np.float64)
        y_arr = np.array([r[1] for r in rows], dtype=np.float64)
        m = len(y_arr)

        if req.remove_mean:
            y_arr = y_arr - np.mean(y_arr)

        if req.window == "hann":
            y_arr = y_arr * np.hanning(m)
        elif req.window == "hamming":
            y_arr = y_arr * np.hamming(m)

        diffs = np.diff(x_arr)
        pos_diffs = diffs[diffs > 0]
        dt = float(np.median(pos_diffs)) if len(pos_diffs) > 0 else 1.0
        is_time = ds["x_type"] == "datetime"
        dt_sec = dt / 1000.0 if is_time else dt

        fft_vals = np.fft.rfft(y_arr)
        mags = (2.0 / m) * np.abs(fft_vals)[1:]
        freqs_hz = np.fft.rfftfreq(m, d=dt_sec)[1:]

        # Pick friendly frequency unit
        if not is_time:
            scale, unit = 1.0, "cycles/sample" if ds["x_type"] == "index" else f"1/{ds['x_col']}"
        elif dt_sec < 1.0:
            scale, unit = 1.0, "Hz"
        elif dt_sec < 3600.0:
            scale, unit = 3600.0, "cycles/hour"
        else:
            scale, unit = 86400.0, "cycles/day"

        freqs_disp = freqs_hz * scale

        # Extract Top 3 Dominant Peaks
        peak_indices = np.argsort(mags)[::-1][:3]
        top_peaks = []
        for idx in peak_indices:
            f_hz = float(freqs_hz[idx])
            period_sec = (1.0 / f_hz) if f_hz > 0 else 0.0
            top_peaks.append({
                "freq": round(float(freqs_disp[idx]), 4),
                "mag": round(float(mags[idx]), 4),
                "period_sec": round(period_sec, 2),
            })

        # Downsample spectrum display to max 2000 bins
        step = max(1, len(freqs_disp) // 2000)
        spectra.append({
            "label": f"{ds['name']} · {spec.column}",
            "unit": unit,
            "is_time": is_time,
            "dt_sec": round(dt_sec, 4),
            "freqs": freqs_disp[::step].round(5).tolist(),
            "mags": mags[::step].round(5).tolist(),
            "top_peaks": top_peaks,
        })

    return {"spectra": spectra}


# ==============================================================================
# API Endpoint: Paginated Raw Data Preview (SQL LIMIT / OFFSET)
# ==============================================================================
@app.get("/api/datasets/{dataset_id}/preview")
def preview_dataset(
    dataset_id: str,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=10, le=200),
):
    ds = DATASETS.get(dataset_id)
    if not ds:
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")

    offset = (page - 1) * page_size
    cols_sql = ", ".join(q_ident(c) for c in ds["columns"])
    rows = con.cursor().execute(
        f"SELECT {cols_sql} FROM {ds['view_name']} LIMIT {page_size} OFFSET {offset}"
    ).fetchall()

    formatted_rows = [[str(v) if v is not None else "" for v in row] for row in rows]
    return {
        "columns": ds["columns"],
        "col_types": ds["col_types"],
        "total_rows": ds["row_count"],
        "page": page,
        "page_size": page_size,
        "rows": formatted_rows,
    }


# ==============================================================================
# API Endpoints: 마커(주석) / 파생 컬럼 / 내보내기 / 파일 탐색 / Parquet 변환
# ==============================================================================
@app.get("/api/datasets/{dataset_id}/marker-columns")
def marker_columns(dataset_id: str):
    """문자열 컬럼 중 값이 들어 있는 행이 있는 것(마커 후보). 등록 때가 아니라 설정을 열 때 한 번만 스캔한다."""
    ds = DATASETS.get(dataset_id)
    if not ds:
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")
    cols = [c for c in ds["columns"] if ds["col_types"].get(c) == "string" and c != ds["x_col"]]
    if not cols:
        return {"columns": []}
    sel = ", ".join(f"COUNT(NULLIF(TRIM(CAST({q_ident(c)} AS VARCHAR)), ''))" for c in cols)
    row = con.cursor().execute(f"SELECT {sel} FROM {ds['view_name']}").fetchone()
    out = [{"column": c, "count": int(n), "likely": 0 < int(n) <= max(1000, ds["row_count"] * 0.05)} for c, n in zip(cols, row) if n]
    out.sort(key=lambda t: t["count"])
    return {"columns": out}


@app.get("/api/datasets/{dataset_id}/markers")
def list_markers(dataset_id: str, column: str, limit: int = Query(default=2000, ge=1, le=20000)):
    ds = DATASETS.get(dataset_id)
    if not ds or column not in ds["columns"]:
        raise HTTPException(status_code=404, detail="데이터셋 또는 컬럼을 찾을 수 없습니다.")
    rows = fetch_markers(ds, column, limit + 1)
    return {"markers": [{"x": float(x), "label": lb} for x, lb in rows[:limit]], "truncated": len(rows) > limit}


FORMULA_FUNCS = {"abs", "sqrt", "ln", "log", "log10", "log2", "exp", "power", "pow", "round", "floor", "ceil",
                 "least", "greatest", "sin", "cos", "tan", "sign", "coalesce"}
FORMULA_TOKEN = re.compile(r'\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|("(?:[^"]|"")+")|([^\W\d]\w*)|([-+*/%(),]))')


def compile_formula(expr: str, columns: List[str]) -> str:
    """사용자 수식을 안전한 SQL로 바꾼다: 숫자, 사칙연산, 허용 함수, 이 데이터셋의 컬럼만 통과(열린 SQL 아님)."""
    expr, pos, out = expr.strip(), 0, []
    while pos < len(expr):
        m = FORMULA_TOKEN.match(expr, pos)
        if not m:
            raise HTTPException(status_code=400, detail=f"수식에 허용되지 않는 문자가 있습니다: …{expr[pos:pos + 12]!r}")
        pos = m.end()
        num, qid, ident, op = m.groups()
        if num or op:
            out.append(num or op)
        elif qid or ident:
            name = qid[1:-1].replace('""', '"') if qid else ident
            if ident and expr[pos:].lstrip().startswith("("):
                if ident.lower() not in FORMULA_FUNCS:
                    raise HTTPException(status_code=400, detail=f"허용되지 않는 함수: {ident}")
                out.append(ident.upper())
            elif name in columns:
                out.append(finite_double(q_ident(name)))
            else:
                raise HTTPException(status_code=400, detail=f"알 수 없는 컬럼: {name}")
    if not out:
        raise HTTPException(status_code=400, detail="수식이 비어 있습니다.")
    return "(" + " ".join(out) + ")"


class DerivedRequest(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    kind: Literal["diff", "ratio", "sum", "ma", "mstd", "delta", "expr"]
    a: Optional[str] = None
    b: Optional[str] = None
    window: int = Field(default=10, ge=2, le=100000)
    expr: Optional[str] = Field(default=None, max_length=500)


def derived_sql(ds: Dict[str, Any], req: DerivedRequest) -> str:
    cols = ds["columns"]

    def need(c: Optional[str]) -> str:
        if not c or c not in cols:
            raise HTTPException(status_code=400, detail=f"컬럼을 선택해 주세요: {c}")
        return finite_double(q_ident(c))

    # shortcut: 창 함수는 쿼리마다 전체 정렬이 필요하다 — 아주 큰 파일에서는 느리다. 필요하면 Parquet 파생 파일로 저장.
    order = "" if ds["x_col"] == "__index__" else f"ORDER BY {get_x_expression(ds)}"
    if req.kind == "expr":
        return compile_formula(req.expr or "", cols)
    if req.kind in ("diff", "sum", "ratio"):
        a, b = need(req.a), need(req.b)
        return {"diff": f"({a} - {b})", "sum": f"({a} + {b})", "ratio": f"({a} / NULLIF({b}, 0))"}[req.kind]
    a = need(req.a)
    if req.kind == "delta":
        return f"({a} - LAG({a}) OVER ({order}))"
    frame = f"ROWS BETWEEN {req.window - 1} PRECEDING AND CURRENT ROW"
    fn = "AVG" if req.kind == "ma" else "STDDEV_SAMP"
    return f"{fn}({a}) OVER ({order} {frame})"


def apply_derived(ds: Dict[str, Any], req: DerivedRequest) -> None:
    meta = INTERNAL[ds["id"]]
    name = req.name.strip()
    if not name or name in ds["columns"] or name == "__row_idx":
        raise HTTPException(status_code=400, detail=f"이미 있는 컬럼 이름이거나 사용할 수 없는 이름입니다: {name}")
    if len(meta["derived"]) >= 20:
        raise HTTPException(status_code=400, detail="파생 컬럼은 데이터셋당 20개까지입니다.")
    old = list(meta["derived"])
    meta["derived"].append({**req.model_dump(), "name": name, "sql": derived_sql(ds, req)})
    try:
        build_views(ds)
        describe_into(ds)   # DESCRIBE가 바인딩 오류(없는 컬럼/함수)를 잡아낸다 — 데이터는 읽지 않는다
    except Exception as exc:
        meta["derived"] = old
        build_views(ds)
        describe_into(ds)
        raise HTTPException(status_code=400, detail=f"파생 컬럼을 만들 수 없습니다: {exc}")


@app.post("/api/datasets/{dataset_id}/derived")
def add_derived(dataset_id: str, req: DerivedRequest):
    ds = DATASETS.get(dataset_id)
    if not ds:
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")
    apply_derived(ds, req)
    return {"dataset": ds}


@app.delete("/api/datasets/{dataset_id}/derived/{name}")
def delete_derived(dataset_id: str, name: str):
    ds = DATASETS.get(dataset_id)
    if not ds:
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")
    meta = INTERNAL[dataset_id]
    old = list(meta["derived"])
    meta["derived"] = [d for d in old if d["name"] != name]
    if len(meta["derived"]) == len(old):
        raise HTTPException(status_code=404, detail="파생 컬럼이 없습니다.")
    try:
        build_views(ds)
        describe_into(ds)
    except Exception as exc:   # 다른 파생 컬럼이 이 컬럼을 쓰고 있으면 되돌린다
        meta["derived"] = old
        build_views(ds)
        describe_into(ds)
        raise HTTPException(status_code=400, detail=f"다른 파생 컬럼이 사용 중이라 삭제할 수 없습니다: {exc}")
    return {"dataset": ds}


@app.post("/api/export/csv")
def export_csv(req: TimeSeriesQueryRequest):
    """현재 구간의 원본 행(다운샘플 없음)을 long 형식 CSV로 내려준다. 시간 맞춤/이동/배율이 반영된 값이다."""
    selects = []
    for spec in req.series:
        ds = DATASETS.get(spec.dataset_id)
        if not ds or spec.column not in ds["columns"]:
            continue
        xf = XForm(ds, spec)
        xr = get_x_expression(ds)
        xt, y = xf.x_sql(xr), xf.y_sql(spec.column)
        xs = f"CAST(epoch_ms(CAST(ROUND({xt}) AS BIGINT)) AS VARCHAR)" if ds["x_type"] == "datetime" else f"CAST({xt} AS VARCHAR)"
        where = " AND ".join([f"{xr} IS NOT NULL", f"{y} IS NOT NULL"] + xf.range_parts(xr, req.x_min, req.x_max))
        selects.append(
            f"SELECT {q_str(ds['name'])} AS dataset, {q_str(spec.column)} AS series, {xs} AS x, {y} AS value, {xt} AS xs "
            f"FROM {ds['view_name']} WHERE {where}"
        )
    if not selects:
        raise HTTPException(status_code=400, detail="내보낼 시리즈가 없습니다.")
    dest = TEMP_DIR / f"export_{uuid.uuid4().hex}.csv"
    limit = 5_000_000
    written = con.cursor().execute(
        f"COPY (SELECT dataset, series, x, value FROM ({' UNION ALL '.join(selects)}) ORDER BY dataset, series, xs LIMIT {limit}) "
        f"TO {q_str(normalize_duckdb_path(str(dest)))} (HEADER, DELIMITER ',')"
    ).fetchone()[0]
    return FileResponse(str(dest), media_type="text/csv", filename="ts_export.csv", background=BackgroundTask(os.remove, str(dest)),
                        headers={"X-Truncated": str(limit)} if written >= limit else None)


DATA_EXTS = {".parquet", ".pq", ".csv", ".tsv", ".tab", ".txt"}


@app.get("/api/fs/list")
def fs_list(path: str = ""):
    """로컬 폴더 탐색(파일을 올리지 않고 경로만 연결). 서버가 내 PC에서 도는 앱이라 경로 등록과 같은 권한이다."""
    p = (Path(path).expanduser() if path.strip() else Path.home())
    try:
        p = p.resolve()
        if not p.is_dir():
            raise HTTPException(status_code=400, detail=f"폴더가 아닙니다: {path}")
        entries = []
        for e in sorted(p.iterdir(), key=lambda e: (not e.is_dir(), e.name.lower())):
            if e.name.startswith("."):
                continue
            try:
                if e.is_dir():
                    entries.append({"name": e.name, "kind": "dir", "full": str(e)})
                elif e.suffix.lower() in DATA_EXTS:
                    entries.append({"name": e.name, "kind": "file", "full": str(e), "size": e.stat().st_size})
            except OSError:
                continue
            if len(entries) >= 3000:
                break
    except PermissionError:
        raise HTTPException(status_code=403, detail="이 폴더를 읽을 권한이 없습니다.")
    return {"path": str(p), "parent": str(p.parent) if p.parent != p else None, "entries": entries}


@app.post("/api/datasets/{dataset_id}/to-parquet")
def convert_to_parquet(dataset_id: str):
    """큰 CSV/TSV를 한 번 Parquet으로 저장하고 그 파일로 갈아탄다(이후 조회가 훨씬 빠르다)."""
    ds = DATASETS.get(dataset_id)
    if not ds:
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")
    if ds["format"] == "PARQUET":
        raise HTTPException(status_code=400, detail="이미 Parquet 데이터셋입니다.")
    stem = re.sub(r"[^\w.\-]+", "_", Path(ds["name"]).stem) or "dataset"
    dest, n = UPLOAD_DIR / f"{stem}.parquet", 1
    while dest.exists():
        dest = UPLOAD_DIR / f"{stem}_{n}.parquet"
        n += 1
    try:
        con.cursor().execute(f"COPY (SELECT * FROM b_{dataset_id}) TO {q_str(normalize_duckdb_path(str(dest)))} (FORMAT PARQUET, COMPRESSION ZSTD)")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"변환 실패: {exc}")
    new = register_dataset_view(dest.name, str(dest), "PARQUET")
    if ds["x_col"] in new["columns"] or ds["x_col"] == "__index__":
        new["x_col"], new["x_type"] = ds["x_col"], ds["x_type"]
    for d in ds["derived"]:
        apply_derived(new, DerivedRequest(**d))
    build_views(new)
    delete_dataset(dataset_id)
    return {"dataset": new, "replaced": dataset_id}
