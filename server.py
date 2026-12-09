"""
Сервер 3D-ГИС АСКУЭ (РЭС НЭСК, Кыргызстан).

Запуск:
  python server.py                 # http://127.0.0.1:8000
  HOST=0.0.0.0 PORT=8080 python server.py
  uvicorn server:app --reload      # режим разработки

API:
  GET /api/health          — проверка, что сервер жив
  GET /api/grid            — вся сеть (GeoJSON)
  GET /api/stats           — сводка по потерям
  GET /api/objects/{id}    — один объект (ПС или ТП) с дочерними ТП
  GET /api/geocode?q=...   — поиск адреса (прокси Nominatim с кэшем и лимитом 1 запрос/с)
  GET /api/route?coords=   — маршрут по улицам (прокси OSRM с кэшем)
"""

from __future__ import annotations

import json
import os
import threading
import time
from collections import OrderedDict
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

import fetch_kg_grid

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
GRID_PATH = fetch_kg_grid.GRID_PATH
UA = {"User-Agent": "NESK-ASKUE-GIS/4.0 (student project, KSTU)"}

# Примерные границы Кыргызстана с запасом — маршруты вне их не строим
KG_BBOX = (69.0, 39.0, 80.5, 43.5)  # lon_min, lat_min, lon_max, lat_max


# ---------- данные сети ----------

class GridStore:
    """Читает kg_grid.geojson и перечитывает его, только если файл изменился."""

    def __init__(self, path: Path):
        self.path = path
        self._mtime = None
        self._data: dict | None = None
        self._lock = threading.Lock()

    def get(self) -> dict:
        with self._lock:
            if not self.path.exists():
                raise HTTPException(503, "Нет файла static/kg_grid.geojson — запустите python fetch_kg_grid.py")
            mtime = self.path.stat().st_mtime
            if self._data is None or mtime != self._mtime:
                self._data = json.loads(self.path.read_text(encoding="utf-8"))
                self._mtime = mtime
            return self._data

    def nodes(self) -> list[dict]:
        return [f["properties"] for f in self.get()["features"]
                if f["properties"].get("kind") in ("substation", "transformer")]


grid = GridStore(GRID_PATH)


# ---------- небольшой кэш для внешних сервисов ----------

class TTLCache:
    def __init__(self, maxsize: int = 500, ttl: float = 24 * 3600):
        self.maxsize, self.ttl = maxsize, ttl
        self._items: OrderedDict[str, tuple[float, object]] = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key: str):
        with self._lock:
            item = self._items.get(key)
            if not item or time.time() - item[0] > self.ttl:
                self._items.pop(key, None)
                return None
            self._items.move_to_end(key)
            return item[1]

    def set(self, key: str, value) -> None:
        with self._lock:
            self._items[key] = (time.time(), value)
            self._items.move_to_end(key)
            while len(self._items) > self.maxsize:
                self._items.popitem(last=False)


geocode_cache = TTLCache()
route_cache = TTLCache()
_nominatim_lock = threading.Lock()
_nominatim_last = 0.0


def _http_get(url: str, params: dict, timeout: float = 12):
    import requests  # импорт здесь, чтобы сервер стартовал и без requests

    try:
        r = requests.get(url, params=params, headers=UA, timeout=timeout)
        r.raise_for_status()
        return r.json()
    except Exception as exc:
        raise HTTPException(502, f"Внешний сервис недоступен: {exc.__class__.__name__}") from exc


# ---------- приложение ----------

@asynccontextmanager
async def lifespan(_: FastAPI):
    if not GRID_PATH.exists():
        print("kg_grid.geojson не найден — генерирую демонстрационные данные...")
        fetch_kg_grid.generate(with_osm=False)
    yield


app = FastAPI(title="РЭС НЭСК — 3D-ГИС АСКУЭ Кыргызстан", version="4.0", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=1024)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")  # старые ссылки /static/...


@app.api_route("/", methods=["GET", "HEAD"], include_in_schema=False)
def root():
    return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-cache"})


@app.get("/favicon.ico", include_in_schema=False)
def favicon():
    return FileResponse(STATIC_DIR / "favicon.svg", media_type="image/svg+xml")


@app.get("/api/health")
def health():
    return {"ok": True, "grid": GRID_PATH.exists(), "time": int(time.time())}


@app.get("/api/grid")
def get_grid():
    return JSONResponse(grid.get(), headers={"Cache-Control": "no-cache"})


@app.get("/api/stats")
def stats():
    nodes = grid.nodes()
    by_status = {"normal": 0, "warning": 0, "anomaly": 0}
    for n in nodes:
        by_status[n.get("status", "normal")] = by_status.get(n.get("status", "normal"), 0) + 1
    tps = [n for n in nodes if n["kind"] == "transformer"]
    inp = sum(n["input_kwh"] for n in tps)
    loss = sum(n["loss_kwh"] for n in tps)
    meters = sum(n.get("meters_count", 0) for n in tps)
    online = sum(n.get("meters_online", 0) for n in tps)
    return {
        "period": grid.get().get("meta", {}).get("period"),
        "objects": len(nodes),
        "by_status": by_status,
        "tp_input_kwh": inp,
        "tp_loss_kwh": loss,
        "tp_loss_pct": round(loss / inp * 100, 2) if inp else 0,
        "askue_pct": round(online / meters * 100, 1) if meters else 0,
        "top": sorted(nodes, key=lambda n: n["loss_pct"], reverse=True)[:10],
    }


@app.get("/api/objects/{obj_id}")
def get_object(obj_id: str):
    nodes = grid.nodes()
    obj = next((n for n in nodes if n.get("id") == obj_id), None)
    if obj is None:
        raise HTTPException(404, "Объект не найден")
    children = [n for n in nodes if n.get("parent_id") == obj_id]
    return {"object": obj, "children": children}


@app.get("/api/geocode")
def geocode(q: str = Query(..., min_length=2, max_length=200)):
    """Поиск адреса в Кыргызстане. Соблюдает правила Nominatim: свой User-Agent и не чаще 1 запроса в секунду."""
    global _nominatim_last
    key = q.strip().lower()
    cached = geocode_cache.get(key)
    if cached is not None:
        return cached
    with _nominatim_lock:
        wait = 1.05 - (time.time() - _nominatim_last)
        if wait > 0:
            time.sleep(wait)
        try:
            data = _http_get("https://nominatim.openstreetmap.org/search", {
                "format": "jsonv2", "countrycodes": "kg", "addressdetails": 1,
                "accept-language": "ru", "limit": 5, "q": q,
            })
        finally:
            _nominatim_last = time.time()
    result = [{
        "lat": float(h["lat"]), "lon": float(h["lon"]),
        "display_name": h.get("display_name", ""),
        "address": h.get("address", {}),
    } for h in data]
    geocode_cache.set(key, result)
    return result


@app.get("/api/route")
def route(coords: str = Query(..., description="lon,lat;lon,lat;... (2–5 точек)")):
    try:
        pts = [tuple(float(v) for v in p.split(",")) for p in coords.split(";")]
    except ValueError:
        raise HTTPException(400, "Неверный формат координат")
    if not 2 <= len(pts) <= 5 or any(len(p) != 2 for p in pts):
        raise HTTPException(400, "Нужно от 2 до 5 точек вида lon,lat")
    lo1, la1, lo2, la2 = KG_BBOX
    if not all(lo1 <= x <= lo2 and la1 <= y <= la2 for x, y in pts):
        raise HTTPException(400, "Точки вне Кыргызстана")
    key = ";".join(f"{x:.5f},{y:.5f}" for x, y in pts)
    cached = route_cache.get(key)
    if cached is not None:
        return cached
    data = _http_get(f"https://router.project-osrm.org/route/v1/driving/{key}",
                     {"overview": "full", "geometries": "geojson"}, timeout=15)
    if data.get("code") != "Ok" or not data.get("routes"):
        raise HTTPException(404, "Маршрут не найден")
    r = data["routes"][0]
    result = {
        "coordinates": r["geometry"]["coordinates"],
        "distance_m": r["distance"],
        "legs_m": [leg["distance"] for leg in r.get("legs", [])],
    }
    route_cache.set(key, result)
    return result


# Файлы сайта по относительным путям (как на GitHub Pages). Подключается последним,
# чтобы не перекрывать /api/*.
app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="site")


if __name__ == "__main__":
    import uvicorn

    host = os.getenv("HOST", "127.0.0.1")
    port = int(os.getenv("PORT", "8000"))
    print(f"3D-ГИС АСКУЭ: http://{'localhost' if host in ('0.0.0.0', '127.0.0.1') else host}:{port}")
    uvicorn.run(app, host=host, port=port)
