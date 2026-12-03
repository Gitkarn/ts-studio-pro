import glob
import math
import os
import re
import shutil
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional

import duckdb
import numpy as np
from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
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

APP_VERSION = "0.3.0"
app = FastAPI(title="TS Studio Pro — High-Performance Time-Series Engine", version=APP_VERSION)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

# DuckDB persistent in-memory connection with Out-of-Core spill support
con = duckdb.connect(database=":memory:")
con.execute(f"SET temp_directory='{str(TEMP_DIR).replace(chr(92), '/')}'")
con.execute("SET memory_limit='6GB'")  # Adjust according to your machine RAM
con.execute(f"SET threads={max(2, os.cpu_count() or 4)}")

# Registry of loaded datasets (metadata only — data remains on disk!)
DATASETS: Dict[str, Dict[str, Any]] = {}
DATASET_COUNTER = 0

NUMERIC_TYPE_PREFIXES = (
    "TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT",
    "UTINYINT", "USMALLINT", "UINTEGER", "UBIGINT",
    "FLOAT", "DOUBLE", "DECIMAL", "REAL", "INT"
)
TIME_TYPE_PREFIXES = ("TIMESTAMP", "DATE", "TIME")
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
        if any(raw_dtype.startswith(p) for p in TIME_TYPE_PREFIXES):
            return f"epoch_ms(CAST({col_q} AS TIMESTAMP))"
        return f"epoch_ms(TRY_CAST({col_q} AS TIMESTAMP))"
    return f"TRY_CAST({col_q} AS DOUBLE)"


def register_dataset_view(display_name: str, file_path: str, fmt: str) -> Dict[str, Any]:
    global DATASET_COUNTER
    DATASET_COUNTER += 1
    ds_id = f"ds_{DATASET_COUNTER}"
    view_name = f"v_{ds_id}"
    norm_path = normalize_duckdb_path(file_path)

    # Create a zero-copy view with a stable 0-based __row_idx column
    if fmt == "PARQUET":
        reader_sql = f"read_parquet({q_str(norm_path)}, union_by_name=true)"
    else:
        reader_sql = f"read_csv_auto({q_str(norm_path)}, ignore_errors=true, sample_size=20480)"

    try:
        con.cursor().execute(f"CREATE OR REPLACE VIEW {view_name} AS SELECT (row_number() OVER () - 1) AS __row_idx, * FROM {reader_sql}")
        schema_rows = con.cursor().execute(f"DESCRIBE {view_name}").fetchall()
        row_count = int(con.cursor().execute(f"SELECT COUNT(*) FROM {view_name}").fetchone()[0])
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"파일 등록 실패 ({display_name}): {exc}")

    columns: List[str] = []
    col_types: Dict[str, str] = {}
    raw_types: Dict[str, str] = {}
    numeric_cols: List[str] = []
    best_time_col: Optional[str] = None
    best_score = -1

    for col_name, col_dtype, *_ in schema_rows:
        if col_name == "__row_idx":
            continue
        columns.append(col_name)
        raw_types[col_name] = col_dtype
        ctype = classify_duckdb_type(col_dtype)

        # If string column has timestamp-like name, probe 5 rows to check castability
        if ctype == "string" and TIME_NAME_REGEX.search(col_name):
            probe = con.cursor().execute(
                f"SELECT COUNT(TRY_CAST({q_ident(col_name)} AS TIMESTAMP)) FROM (SELECT {q_ident(col_name)} FROM {view_name} LIMIT 20)"
            ).fetchone()[0]
            if probe > 0:
                ctype = "datetime"

        col_types[col_name] = ctype
        if ctype == "numeric":
            numeric_cols.append(col_name)

        if ctype == "datetime":
            score = 2 if TIME_NAME_REGEX.search(col_name) else 1
            if score > best_score:
                best_score = score
                best_time_col = col_name

    default_x = best_time_col or "__index__"
    default_x_type = "datetime" if best_time_col else "index"

    ds_meta = {
        "id": ds_id,
        "view_name": view_name,
        "name": display_name,
        "path": norm_path,
        "format": fmt,
        "row_count": row_count,
        "columns": columns,
        "col_types": col_types,
        "raw_types": raw_types,
        "numeric_cols": numeric_cols,
        "x_col": default_x,
        "x_type": default_x_type,
    }
    DATASETS[ds_id] = ds_meta
    return ds_meta


def range_sql(x_expr: str, req: Any) -> str:
    """x_min/x_max 구간 조건 (없으면 항상 참)."""
    parts = ["TRUE"]
    if req.x_min is not None:
        parts.append(f"{x_expr} >= {float(req.x_min)}")
    if req.x_max is not None:
        parts.append(f"{x_expr} <= {float(req.x_max)}")
    return " AND ".join(parts)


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


class SeriesSpec(BaseModel):
    dataset_id: str
    column: str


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
async def upload_files(files: List[UploadFile] = File(...)):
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

        dest = UPLOAD_DIR / fname
        n = 1
        while dest.exists():  # 같은 이름이 이미 연결돼 있을 수 있어 덮어쓰지 않음
            dest = UPLOAD_DIR / f"{Path(fname).stem}_{n}{Path(fname).suffix}"
            n += 1
        with dest.open("wb") as buffer:
            shutil.copyfileobj(up.file, buffer)

        meta = register_dataset_view(dest.name, str(dest), fmt)
        registered.append(meta)
    return {"datasets": registered}


@app.post("/api/datasets/sample")
def generate_large_sample(rows: int = Query(default=200_000, ge=1000, le=2_000_000)):
    """Generates two realistic high-row-count Parquet files locally to demonstrate speed."""
    sample_a = UPLOAD_DIR / f"sample_telemetry_A_{rows}.parquet"
    sample_b = UPLOAD_DIR / f"sample_telemetry_B_{rows}.parquet"

    if not sample_a.exists():
        rng = np.random.default_rng(42)
        idx = np.arange(rows, dtype=np.float64)
        # 1-second interval timestamps in ms
        ts_ms = (1_796_000_000_000 + (idx * 1000)).astype(np.int64)
        c1 = np.sin(2 * np.pi * idx / 3600.0)
        c2 = np.sin(2 * np.pi * idx / 600.0)

        power_a = 45.0 + 12.0 * c1 + 4.5 * c2 + rng.normal(0, 1.5, rows)
        temp_a = 55.0 + 0.45 * (power_a - 45.0) + rng.normal(0, 0.8, rows)
        latency_a = np.maximum(2.0, 12.0 + 3.0 * np.abs(c1) + rng.normal(0, 1.0, rows))

        # Inject sparse realistic anomalies
        spike_idx = rng.choice(rows, size=max(10, rows // 20000), replace=False)
        temp_a[spike_idx] += rng.uniform(14.0, 24.0, size=len(spike_idx))
        latency_a[spike_idx] += rng.uniform(30.0, 65.0, size=len(spike_idx))

        con.cursor().execute(
            f"""
            COPY (
                SELECT
                    epoch_ms(ts_ms) AS timestamp,
                    ROUND(temp_a, 3) AS temp_c,
                    ROUND(power_a, 3) AS power_w,
                    ROUND(latency_a, 3) AS latency_ms
                FROM (
                    SELECT
                        unnest($1) AS ts_ms,
                        unnest($2) AS temp_a,
                        unnest($3) AS power_a,
                        unnest($4) AS latency_a
                )
            ) TO {q_str(normalize_duckdb_path(str(sample_a)))} (FORMAT PARQUET, COMPRESSION ZSTD)
            """,
            [ts_ms.tolist(), temp_a.tolist(), power_a.tolist(), latency_a.tolist()],
        )

    if not sample_b.exists():
        rng = np.random.default_rng(99)
        idx = np.arange(rows, dtype=np.float64)
        ts_ms = (1_796_000_000_000 + (idx * 1000)).astype(np.int64)
        c1 = np.cos(2 * np.pi * idx / 2700.0)
        c2 = np.sin(2 * np.pi * idx / 600.0)

        power_b = 36.0 + 9.0 * c1 + 3.2 * c2 + rng.normal(0, 1.1, rows)
        temp_b = 48.0 + 0.40 * (power_b - 36.0) + rng.normal(0, 0.7, rows)
        latency_b = np.maximum(1.5, 9.0 + 2.2 * np.abs(c1) + rng.normal(0, 0.8, rows))

        spike_idx = rng.choice(rows, size=max(8, rows // 25000), replace=False)
        temp_b[spike_idx] += rng.uniform(12.0, 20.0, size=len(spike_idx))

        con.cursor().execute(
            f"""
            COPY (
                SELECT
                    epoch_ms(ts_ms) AS timestamp,
                    ROUND(temp_b, 3) AS temp_c,
                    ROUND(power_b, 3) AS power_w,
                    ROUND(latency_b, 3) AS latency_ms
                FROM (
                    SELECT
                        unnest($1) AS ts_ms,
                        unnest($2) AS temp_b,
                        unnest($3) AS power_b,
                        unnest($4) AS latency_b
                )
            ) TO {q_str(normalize_duckdb_path(str(sample_b)))} (FORMAT PARQUET, COMPRESSION ZSTD)
            """,
            [ts_ms.tolist(), temp_b.tolist(), power_b.tolist(), latency_b.tolist()],
        )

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
    return {"dataset": ds}


@app.delete("/api/datasets/{dataset_id}")
def delete_dataset(dataset_id: str):
    ds = DATASETS.pop(dataset_id, None)
    if not ds:
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")
    try:
        con.cursor().execute(f"DROP VIEW IF EXISTS {ds['view_name']}")
    except Exception:
        pass
    return {"deleted": dataset_id}


# ==============================================================================
# API Endpoint: Dynamic Zoom M4 Resampling + Stats + Anomalies
# ==============================================================================
@app.post("/api/query/timeseries")
def query_timeseries(req: TimeSeriesQueryRequest):
    results = []
    all_anomalies = []

    for spec in req.series:
        ds = DATASETS.get(spec.dataset_id)
        if not ds or spec.column not in ds["columns"]:
            continue

        view = ds["view_name"]
        x_expr = get_x_expression(ds)
        y_expr = f"TRY_CAST({q_ident(spec.column)} AS DOUBLE)"

        where_parts = [f"{x_expr} IS NOT NULL", f"{y_expr} IS NOT NULL"]
        if req.x_min is not None:
            where_parts.append(f"{x_expr} >= {float(req.x_min)}")
        if req.x_max is not None:
            where_parts.append(f"{x_expr} <= {float(req.x_max)}")
        where_sql = " AND ".join(where_parts)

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
        x_expr = get_x_expression(ds)
        y_expr = f"TRY_CAST({q_ident(spec.column)} AS DOUBLE)"

        where_parts = [f"{y_expr} IS NOT NULL"]
        if req.x_min is not None:
            where_parts.append(f"{x_expr} >= {float(req.x_min)}")
        if req.x_max is not None:
            where_parts.append(f"{x_expr} <= {float(req.x_max)}")
        where_sql = " AND ".join(where_parts)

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
    specs = [s for s in req.series if s.dataset_id in DATASETS]
    n = len(specs)
    labels = [f"{DATASETS[s.dataset_id]['name']} · {s.column}" for s in specs]
    matrix = [[1.0 if i == j else 0.0 for j in range(n)] for i in range(n)]

    for i in range(n):
        for j in range(i + 1, n):
            ds_a = DATASETS[specs[i].dataset_id]
            ds_b = DATASETS[specs[j].dataset_id]
            ya = f"TRY_CAST({q_ident(specs[i].column)} AS DOUBLE)"
            yb = f"TRY_CAST({q_ident(specs[j].column)} AS DOUBLE)"

            if ds_a["id"] == ds_b["id"]:
                xr = range_sql(get_x_expression(ds_a), req)
                r_val = con.cursor().execute(f"SELECT CORR({ya}, {yb}) FROM {ds_a['view_name']} WHERE {xr}").fetchone()[0]
            else:
                xa = get_x_expression(ds_a)
                xb = get_x_expression(ds_b)
                r_val = con.cursor().execute(
                    f"""
                    WITH a AS (
                        SELECT {xa} AS x, {ya} AS y FROM {ds_a['view_name']}
                        WHERE {xa} IS NOT NULL AND {ya} IS NOT NULL AND {range_sql(xa, req)} ORDER BY x
                    ),
                    b AS (
                        SELECT {xb} AS x, {yb} AS y FROM {ds_b['view_name']}
                        WHERE {xb} IS NOT NULL AND {yb} IS NOT NULL AND {range_sql(xb, req)} ORDER BY x
                    )
                    SELECT CORR(a.y, b.y)
                    FROM a ASOF JOIN b ON a.x >= b.x
                    """
                ).fetchone()[0]

            r_clean = round(float(r_val), 4) if r_val is not None and math.isfinite(r_val) else 0.0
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
        x_expr = get_x_expression(ds)
        y_expr = f"TRY_CAST({q_ident(spec.column)} AS DOUBLE)"

        where_parts = [f"{x_expr} IS NOT NULL", f"{y_expr} IS NOT NULL"]
        if req.x_min is not None:
            where_parts.append(f"{x_expr} >= {float(req.x_min)}")
        if req.x_max is not None:
            where_parts.append(f"{x_expr} <= {float(req.x_max)}")
        where_sql = " AND ".join(where_parts)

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
            scale, unit = 1.0, "cycles/sample"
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
