"""순수 로직 테스트 (서버 불필요): .venv/bin/python test_core.py"""
import app as A

anchors = lambda *t: [dict(src=s, dst=d, keep=k) for s, d, k in t]
close = lambda a, b: abs(a - b) < 1e-9

# 사용자 예시: A는 0–5 구간, 쉬고, 10–15 구간. B는 0–6, 5초 쉬고, 11–17 → B 길이만 5로 줄고 쉬는 구간은 그대로
segs = A.build_warp_segments(anchors((0, 0, False), (6, 5, True), (11, 10, False), (17, 15, False)))
for x, want in [(0, 0), (3, 2.5), (6, 5), (8.5, 7.5), (11, 10), (14, 12.5), (17, 15), (20, 18), (-2, -2)]:
    assert close(A.warp_fwd(x, segs), want), (x, A.warp_fwd(x, segs), want)

# 쉬는 구간 길이가 다르면: 연속·단조 + 누적 드리프트(B 쉬는 구간 7초 vs A 5초 → 뒤 워크로드 +2초 밀림)
segs = A.build_warp_segments(anchors((0, 0, False), (6, 5, True), (13, 10, False), (19, 15, False)))
xs = [i * 0.25 for i in range(-8, 100)]
ys = [A.warp_fwd(x, segs) for x in xs]
assert all(b > a for a, b in zip(ys, ys[1:])), "단조 증가가 아님"
assert close(A.warp_fwd(13, segs), 12.0) and close(A.warp_fwd(19, segs), 17.0)
for x in xs:
    assert close(A.warp_inv(A.warp_fwd(x, segs), segs), x), x

# 잘못된 앵커는 400
for bad in (anchors((5, 0, False), (5, 3, False)), anchors((0, 5, False), (6, 5, False))):
    try:
        A.build_warp_segments(bad); raise SystemExit("거부되어야 함")
    except A.HTTPException as e:
        assert e.status_code == 400

# DuckDB CASE 식과 Python 함수가 같은 값을 낸다
pts = [-3, 0, 2, 6, 9.5, 13, 16, 19, 40]
case = A.warp_sql("v", segs)
got = [r[0] for r in A.con.execute(f"SELECT {case} FROM (SELECT CAST(c AS DOUBLE) AS v FROM (VALUES {','.join(f'({float(p)})' for p in pts)}) t(c)) ORDER BY v").fetchall()]
assert all(close(g, A.warp_fwd(p, segs)) for g, p in zip(got, sorted(pts))), got

# XForm: 이동/배율의 앞뒤 변환이 서로 역
spec = A.SeriesSpec(dataset_id="x", column="c", xshift=100.0, xscale=2.0, warp=[A.WarpAnchor(src=0, dst=0, keep=False), A.WarpAnchor(src=10, dst=5, keep=False)])
A.INTERNAL["x"] = {"minx": {"t": 0.0}}
ds = {"id": "x", "x_col": "t", "view_name": "none"}
xf = A.XForm(ds, spec)
for x in (-5, 0, 3, 10, 25):
    assert close(xf.inv(xf.fwd(x)), x)
try:
    A.SeriesSpec(dataset_id="x", column="c", xscale=0)
    raise SystemExit("xscale=0은 거부되어야 함")
except Exception:
    pass

# 수식 컴파일러: 허용된 것만 통과
fa, fbc = A.finite_double('"a"'), A.finite_double('"b c"')
assert A.compile_formula('a * 2 + ABS("b c")', ["a", "b c"]) == f"({fa} * 2 + ABS ( {fbc} ))"
for bad in ("a; DROP VIEW x", "read_csv('/etc/passwd')", "a + zz", "(select 1)"):
    try:
        A.compile_formula(bad, ["a"]); raise SystemExit(f"거부되어야 함: {bad}")
    except A.HTTPException as e:
        assert e.status_code == 400
print("test_core ALL PASS")
