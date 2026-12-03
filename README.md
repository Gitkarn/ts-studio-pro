# TS Studio Pro

로컬 PC에서 서버를 띄워 CSV / TSV / Parquet 시계열 데이터를 분석·시각화하는 웹 앱.
FastAPI + DuckDB(디스크 직접 스캔) + NumPy + Plotly.js. 브라우저에는 화면에 필요한 포인트(M4 다운샘플링)만 전송합니다.

## 실행

```bash
python3 -m venv .venv
source .venv/bin/activate          # Windows: .\.venv\Scripts\activate
pip install -r requirements.txt
uvicorn app:app --host 127.0.0.1 --port 8000
```

브라우저에서 http://127.0.0.1:8000 접속. 우측 상단 "샘플 데이터" 버튼으로 바로 써볼 수 있습니다.

- **대용량 파일**은 업로드 대신 좌측 "로컬 파일 경로 직접 연결"에 절대 경로(와일드카드 가능)를 입력하세요. 복사 없이 DuckDB가 직접 읽습니다.
- 지원 형식: `.csv` `.tsv` `.tab` `.txt` `.parquet` `.pq`
- 기능: 동적 줌 리샘플링 / 통계·이상치(Z-Score, IQR) / 히스토그램 / 상관관계(ASOF JOIN) / FFT / 데이터 미리보기
- 파일은 창 어디에나 끌어다 놓아도 업로드됩니다. 데이터셋마다 X축 컬럼을 고를 수 있습니다.
- 화면: 테마 4종(우측 상단), 사이드바 너비 조절(드래그 / ←→ 키 / 더블클릭 초기화)과 접기(`[` 키). 설정은 브라우저에 저장됩니다.

## 테스트

서버를 띄운 상태에서:

```bash
python smoke_test.py
```

## 참고

- 서버는 `127.0.0.1`에만 바인딩됩니다. 로컬 파일을 읽는 앱이므로 외부 노출(`0.0.0.0`)은 하지 마세요.
- 프론트엔드는 외부 CDN 없이 동작합니다 (Plotly는 `static/vendor/`에 포함). 인터넷 연결이 필요 없습니다.
- 메모리 한도는 `app.py`의 `SET memory_limit='6GB'`에서 조정합니다.
