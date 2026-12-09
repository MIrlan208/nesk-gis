"""
Генератор данных для 3D-ГИС АСКУЭ (РЭС НЭСК, Кыргызстан).

Что делает:
  1. Строит демонстрационную сеть ПС → ТП с балансовой моделью АСКУЭ
     (отпуск в сеть, полезный отпуск по счётчикам, потери, покрытие АСКУЭ,
     история потерь за 12 месяцев) → static/kg_grid.geojson
  2. По желанию скачивает реальные подстанции и трансформаторы из OpenStreetMap
     (Overpass API) → static/osm_power.geojson (отдельный слой на карте).

Запуск:
  python fetch_kg_grid.py            # данные сети + слой OSM
  python fetch_kg_grid.py --no-osm   # только данные сети (без интернета)
  python fetch_kg_grid.py --seed 7   # другой набор случайных значений
"""

from __future__ import annotations

import argparse
import json
import math
import random
import sys
from datetime import date, datetime, timezone
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
GRID_PATH = STATIC_DIR / "kg_grid.geojson"
OSM_PATH = STATIC_DIR / "osm_power.geojson"

OVERPASS_URLS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://lz4.overpass-api.de/api/interpreter",
]
OVERPASS_QUERY = """
[out:json][timeout:90];
area["ISO3166-1"="KG"][admin_level=2]->.kg;
(
  node["power"~"^(substation|transformer)$"](area.kg);
  way["power"~"^(substation|transformer)$"](area.kg);
);
out center tags;
"""
HEADERS = {"User-Agent": "NESK-ASKUE-GIS/4.0 (student project, KSTU)"}

# Пороги статусов по уровню потерь, % (единые для генератора и интерфейса)
THRESHOLDS = {
    "substation": {"warning": 7.5, "anomaly": 12.5},
    "transformer": {"warning": 8.0, "anomaly": 14.5},
}

MONTHS_RU = ["янв", "фев", "мар", "апр", "май", "июн",
             "июл", "авг", "сен", "окт", "ноя", "дек"]

# Узловые подстанции (ПС) и распределительные трансформаторные пункты (ТП).
# Координаты ориентировочные, для демонстрации.
SUBSTATIONS = [
    ("ПС-220 «Главная»", "Чуйская обл. / г. Бишкек", 74.5698, 42.8746, "220 кВ", [
        ("ТП-101 (мкр. Джал)", 74.5625, 42.8435),
        ("ТП-102 (мкр. Асанбай)", 74.6145, 42.8380),
        ("ТП-103 (р-н Моссовета)", 74.5960, 42.8765),
    ]),
    ("ПС-110 «Восточная»", "г. Бишкек / Восток-5", 74.6420, 42.8790, "110 кВ", [
        ("ТП-104 (мкр. Восток-5)", 74.6465, 42.8740),
        ("ТП-105 (р-н Аламедин-1)", 74.6380, 42.8895),
        ("ТП-106 (ул. Жибек Жолу)", 74.6290, 42.8835),
    ]),
    ("ПС-110 «Кант-Узловая»", "Чуйская обл. / г. Кант", 74.8495, 42.8890, "110 кВ", [
        ("ТП-201 (р-н 2 микрорайона)", 74.8565, 42.8865),
        ("ТП-202 (р-н ул. Ленина / центр)", 74.8510, 42.8915),
        ("ТП-203 (р-н ул. Гризодубовой / север)", 74.8475, 42.8975),
        ("ТП-204 (р-н южной промзоны)", 74.8455, 42.8810),
    ]),
    ("ПС-110 «Лебединовка»", "Чуйская обл. / Лебединовка", 74.6780, 42.8860, "110 кВ", [
        ("ТП-205 (с. Лебединовка, центр)", 74.6745, 42.8895),
        ("ТП-206 (с. Новопокровка)", 74.7260, 42.8870),
    ]),
    ("ПС-110 «Сокулук»", "Чуйская обл. / г. Сокулук", 74.3050, 42.8680, "110 кВ", [
        ("ТП-207 (Сокулук, центр)", 74.3015, 42.8650),
        ("ТП-208 (с. Военно-Антоновка)", 74.3740, 42.8690),
    ]),
    ("ПС-110 «Токмок»", "Чуйская обл. / г. Токмок", 75.3010, 42.8420, "110 кВ", [
        ("ТП-209 (Токмок, мкр. 1)", 75.2950, 42.8460),
        ("ТП-210 (Токмок, юг)", 75.3060, 42.8350),
    ]),
    ("ПС-220 «Ош-Центральная»", "Ошская обл. / г. Ош", 72.7980, 40.5140, "220 кВ", [
        ("ТП-301 (Ош, мкр. Черёмушки)", 72.8050, 40.5220),
        ("ТП-302 (Ош, р-н Сулайман-Тоо)", 72.7890, 40.5310),
    ]),
    ("ПС-110 «Кара-Суу»", "Ошская обл. / г. Кара-Суу", 72.8660, 40.7040, "110 кВ", [
        ("ТП-303 (Кара-Суу, центр)", 72.8630, 40.7070),
    ]),
    ("ПС-110 «Джалал-Абад»", "Джалал-Абадская обл. / г. Джалал-Абад", 73.0000, 40.9330, "110 кВ", [
        ("ТП-401 (Джалал-Абад, центр)", 72.9960, 40.9360),
    ]),
    ("ПС-110 «Каракол»", "Иссык-Кульская обл. / г. Каракол", 78.3936, 42.4907, "110 кВ", [
        ("ТП-501 (Каракол, центр)", 78.3910, 42.4930),
    ]),
    ("ПС-110 «Балыкчы»", "Иссык-Кульская обл. / г. Балыкчы", 76.1860, 42.4600, "110 кВ", [
        ("ТП-502 (Балыкчы, центр)", 76.1820, 42.4630),
    ]),
    ("ПС-110 «Нарын»", "Нарынская обл. / г. Нарын", 75.9910, 41.4280, "110 кВ", [
        ("ТП-601 (Нарын, центр)", 75.9870, 41.4310),
    ]),
    ("ПС-110 «Талас»", "Таласская обл. / г. Талас", 72.2427, 42.5228, "110 кВ", [
        ("ТП-701 (Талас, центр)", 72.2400, 42.5250),
    ]),
    ("ПС-110 «Баткен»", "Баткенская обл. / г. Баткен", 70.8190, 40.0620, "110 кВ", [
        ("ТП-801 (Баткен, центр)", 70.8160, 40.0640),
    ]),
]


def status_for(kind: str, loss_pct: float) -> str:
    t = THRESHOLDS[kind]
    if loss_pct >= t["anomaly"]:
        return "anomaly"
    if loss_pct >= t["warning"]:
        return "warning"
    return "normal"


def report_months(today: date | None = None) -> tuple[str, list[str]]:
    """Отчётный период = прошлый полный месяц; история = 12 месяцев до него включительно."""
    today = today or date.today()
    y, m = today.year, today.month - 1
    if m == 0:
        y, m = y - 1, 12
    labels = []
    for k in range(11, -1, -1):
        mm, yy = m - k, y
        while mm <= 0:
            mm += 12
            yy -= 1
        labels.append(f"{MONTHS_RU[mm - 1]} {str(yy)[2:]}")
    return f"{y}-{m:02d}", labels


def loss_history(rng: random.Random, current: float, labels: list[str]) -> list[float]:
    """12 значений потерь (%) с зимним сезонным ростом; последнее = текущее значение."""
    hist = []
    for label in labels[:-1]:
        month_idx = MONTHS_RU.index(label.split()[0])  # 0..11
        winter = math.cos((month_idx) / 12 * 2 * math.pi)  # +1 в январе, −1 в июле
        val = current * (0.85 + 0.12 * winter) + rng.uniform(-1.2, 1.2)
        hist.append(round(max(1.0, val), 1))
    hist.append(current)
    return hist


def build_grid(seed: int) -> dict:
    period, labels = report_months()
    features: list[dict] = []

    for idx, (name, region, lon, lat, voltage, tps) in enumerate(SUBSTATIONS, start=1):
        ps_id = f"PS-{idx:02d}"
        children_input = 0.0
        children_meters = 0

        for t_idx, (tp_name, t_lon, t_lat) in enumerate(tps, start=1):
            rng = random.Random(seed * 10_000 + idx * 100 + t_idx)
            tp_id = f"TP-{idx:02d}-{t_idx}"
            meters = rng.randint(60, 240)
            meters_online = round(meters * rng.uniform(0.78, 1.0))
            useful = round(meters * rng.uniform(140, 260))  # кВт·ч по счётчикам абонентов
            loss_pct = round(rng.triangular(2.5, 24.0, 4.0), 1)  # чаще норма, иногда — сильные аномалии
            input_kwh = round(useful / (1 - loss_pct / 100))
            loss_kwh = input_kwh - useful
            loss_pct = round(loss_kwh / input_kwh * 100, 1)  # пересчёт после округлений
            children_input += input_kwh
            children_meters += meters

            features.append({
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [t_lon, t_lat]},
                "properties": {
                    "id": tp_id,
                    "name": tp_name,
                    "kind": "transformer",
                    "kind_label": "Трансформаторный пункт (ТП 10/0,4 кВ)",
                    "parent_id": ps_id,
                    "parent_ps": name,
                    "region": region,
                    "voltage": "10/0,4 кВ",
                    "capacity_kva": rng.choice([160, 250, 400, 630]),
                    "meters_count": meters,
                    "meters_online": meters_online,
                    "askue_pct": round(meters_online / meters * 100, 1),
                    "input_kwh": input_kwh,
                    "useful_kwh": useful,
                    "loss_kwh": loss_kwh,
                    "loss_pct": loss_pct,
                    "status": status_for("transformer", loss_pct),
                    "history": loss_history(rng, loss_pct, labels),
                    "lon": t_lon,
                    "lat": t_lat,
                },
            })
            features.append({
                "type": "Feature",
                "geometry": {"type": "LineString", "coordinates": [[lon, lat], [t_lon, t_lat]]},
                "properties": {
                    "kind": "line",
                    "voltage": "10 кВ",
                    "from_id": ps_id,
                    "to_id": tp_id,
                    "from_ps": name,
                    "to_tp": tp_name,
                    "status": status_for("transformer", loss_pct),
                },
            })

        # Баланс ПС: отпуск в сеть = отпуск на ТП + прочие фидеры + потери в сети 10 кВ
        rng = random.Random(seed * 10_000 + idx)
        other_feeders = round(rng.uniform(40_000, 110_000))
        ps_loss_pct = round(rng.triangular(3.0, 14.5, 4.0), 1)
        delivered = children_input + other_feeders
        ps_input = round(delivered / (1 - ps_loss_pct / 100))
        ps_loss = ps_input - round(delivered)
        ps_loss_pct = round(ps_loss / ps_input * 100, 1)

        features.append({
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [lon, lat]},
            "properties": {
                "id": ps_id,
                "name": name,
                "kind": "substation",
                "kind_label": "Узловая подстанция (ПС)",
                "parent_id": None,
                "parent_ps": "Магистральная сеть 110–220 кВ",
                "region": region,
                "voltage": voltage,
                "tp_count": len(tps),
                "meters_count": children_meters + rng.randint(400, 1200),
                "input_kwh": ps_input,
                "useful_kwh": round(delivered),
                "tp_input_kwh": round(children_input),
                "other_feeders_kwh": other_feeders,
                "loss_kwh": ps_loss,
                "loss_pct": ps_loss_pct,
                "status": status_for("substation", ps_loss_pct),
                "history": loss_history(rng, ps_loss_pct, labels),
                "lon": lon,
                "lat": lat,
            },
        })

    return {
        "type": "FeatureCollection",
        "meta": {
            "title": "РЭС НЭСК — балансы АСКУЭ (демонстрационные данные)",
            "demo": True,
            "period": period,
            "history_labels": labels,
            "thresholds": THRESHOLDS,
            "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "seed": seed,
        },
        "features": features,
    }


def fetch_osm(timeout: int = 100) -> dict | None:
    """Реальные подстанции/трансформаторы КР из OpenStreetMap. None — если все серверы недоступны."""
    try:
        import requests
    except ImportError:
        print("  Модуль requests не установлен — слой OSM пропущен (pip install requests).")
        return None

    for url in OVERPASS_URLS:
        try:
            print(f"  OSM: запрос к {url} ...")
            resp = requests.post(url, data={"data": OVERPASS_QUERY}, headers=HEADERS, timeout=timeout)
            resp.raise_for_status()
            elements = resp.json().get("elements", [])
        except Exception as exc:  # сеть, таймаут, некорректный JSON
            print(f"  OSM: сервер недоступен ({exc.__class__.__name__}: {exc})")
            continue

        feats = []
        for el in elements:
            if el["type"] == "node":
                lon, lat = el.get("lon"), el.get("lat")
            else:
                c = el.get("center") or {}
                lon, lat = c.get("lon"), c.get("lat")
            if lon is None or lat is None:
                continue
            tags = el.get("tags", {})
            feats.append({
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [round(lon, 6), round(lat, 6)]},
                "properties": {
                    "osm_id": f"{el['type']}/{el['id']}",
                    "power": tags.get("power", ""),
                    "name": tags.get("name:ru") or tags.get("name") or "",
                    "voltage": tags.get("voltage", ""),
                    "operator": tags.get("operator", ""),
                    "ref": tags.get("ref", ""),
                },
            })
        print(f"  OSM: получено объектов — {len(feats)}")
        return {
            "type": "FeatureCollection",
            "meta": {
                "source": "© участники OpenStreetMap, ODbL",
                "fetched_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            },
            "features": feats,
        }
    return None


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)  # атомарная замена: сервер никогда не отдаст наполовину записанный файл


def generate(seed: int = 42, with_osm: bool = True) -> None:
    grid = build_grid(seed)
    write_json(GRID_PATH, grid)
    nodes = [f for f in grid["features"] if f["properties"]["kind"] in ("substation", "transformer")]
    print(f"Сеть: {len(nodes)} объектов (ПС + ТП) → {GRID_PATH.relative_to(BASE_DIR)}")

    if not with_osm:
        return
    osm = fetch_osm()
    if osm is not None:
        write_json(OSM_PATH, osm)
        print(f"Слой OSM → {OSM_PATH.relative_to(BASE_DIR)}")
    elif OSM_PATH.exists():
        print("OSM недоступен — оставлен прежний файл osm_power.geojson")
    else:
        write_json(OSM_PATH, {"type": "FeatureCollection", "features": []})
        print("OSM недоступен — создан пустой слой osm_power.geojson")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Генератор данных 3D-ГИС АСКУЭ")
    ap.add_argument("--seed", type=int, default=42, help="зерно случайных значений (по умолчанию 42)")
    ap.add_argument("--no-osm", action="store_true", help="не загружать реальные объекты из OSM")
    args = ap.parse_args(argv)
    generate(seed=args.seed, with_osm=not args.no_osm)
    print("Готово.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
