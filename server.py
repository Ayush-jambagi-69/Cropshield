# CropShield - Real Sentinel-2 Multi-Spectral Analytical Engine v3.2
# Production Real Satellite Data Provider powered by Planetary Computer STAC & Open-Meteo

import io
import math
import os
import re
import threading
import time
import requests
import numpy as np
from datetime import datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor, as_completed
from flask import Flask, request, jsonify, send_from_directory, send_file
from flask_cors import CORS
from reportlab.lib.pagesizes import letter
from reportlab.lib import colors
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle, HRFlowable, KeepTogether
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.graphics.shapes import Drawing, Rect, Polygon as RLPolygon, String, Line

app = Flask(__name__, static_folder='.', static_url_path='')
CORS(app)

REQUIRED_BANDS = ("B02", "B03", "B04", "B05", "B08", "B11")

# Configurable NDVI vegetation-condition thresholds (approximate categories, not disease diagnoses)
HEALTH_THRESHOLDS = {
    "healthy_min_ndvi": 0.60,
    "moderate_min_ndvi": 0.35,
}


def classify_ndvi_health(ndvi, thresholds=HEALTH_THRESHOLDS):
    """Classify a valid NDVI value into healthy, moderate, or stressed."""
    if ndvi is None:
        return None
    try:
        val = float(ndvi)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(val):
        return None
    if val >= thresholds["healthy_min_ndvi"]:
        return "healthy"
    if val >= thresholds["moderate_min_ndvi"]:
        return "moderate"
    return "stressed"

# SAS token cache (avoids repeated Planetary Computer auth calls)
_SAS_TOKEN_CACHE = {"token": None, "expires": 0}
_TOKEN_LOCK = threading.Lock()


def _is_valid_lat_lng(lat, lng):
    try:
        lat_f = float(lat)
        lng_f = float(lng)
    except (TypeError, ValueError):
        return False
    return (
        math.isfinite(lat_f)
        and math.isfinite(lng_f)
        and -90.0 <= lat_f <= 90.0
        and -180.0 <= lng_f <= 180.0
    )


def _safe_float(val, default=0.0):
    try:
        if val is None:
            return default
        f = float(val)
        return f if math.isfinite(f) else default
    except (TypeError, ValueError):
        return default


def invalidate_pc_token():
    with _TOKEN_LOCK:
        _SAS_TOKEN_CACHE["token"] = None
        _SAS_TOKEN_CACHE["expires"] = 0


def get_pc_token(force_refresh=False):
    with _TOKEN_LOCK:
        now = time.time()
        if not force_refresh and _SAS_TOKEN_CACHE["token"] and _SAS_TOKEN_CACHE["expires"] > now + 300:
            return _SAS_TOKEN_CACHE["token"]
        try:
            resp = requests.get(
                "https://planetarycomputer.microsoft.com/api/sas/v1/token/sentinel-2-l2a",
                timeout=6
            )
            if resp.status_code == 200:
                token = resp.json().get("token")
                if token:
                    _SAS_TOKEN_CACHE["token"] = token
                    _SAS_TOKEN_CACHE["expires"] = now + 2700
                    return token
        except Exception as e:
            print(f"Token error: {e}")
        return None


def get_boa_offset(scene):
    """Returns radiometric BOA offset in DN units for Sentinel-2 L2A scenes."""
    props = (scene or {}).get("properties", {})
    pb = props.get("s2:processing_baseline")
    if pb is not None:
        try:
            return -1000.0 if float(pb) >= 4.0 else 0.0
        except (TypeError, ValueError):
            pass
    # Fallback: check scene ID date or default PB 04.00+ offset for recent scenes
    dt_str = props.get("datetime", "")
    if dt_str >= "2022-01-25":
        return -1000.0
    return 0.0


def find_candidate_scenes(lat, lng, max_cloud=35):
    """Finds recent Sentinel-2 scenes intersecting a coordinate, preferring low cloud and low nodata."""
    end_dt = datetime.now(timezone.utc)
    start_dt = end_dt - timedelta(days=365)
    date_str = f"{start_dt.strftime('%Y-%m-%d')}T00:00:00Z/{end_dt.strftime('%Y-%m-%d')}T23:59:59Z"
    point_geom = {"type": "Point", "coordinates": [float(lng), float(lat)]}

    for cloud_limit in [max_cloud, 60, 90, 101]:
        try:
            resp = requests.post(
                "https://planetarycomputer.microsoft.com/api/stac/v1/search",
                json={
                    "collections": ["sentinel-2-l2a"],
                    "intersects": point_geom,
                    "datetime": date_str,
                    "limit": 5,
                    "query": {"eo:cloud_cover": {"lt": cloud_limit}},
                    "sortby": [{"field": "properties.datetime", "direction": "desc"}]
                },
                timeout=8
            )
            if resp.status_code == 200:
                features = resp.json().get("features", [])
                if features:
                    low_nodata = [
                        f for f in features
                        if _safe_float(f.get("properties", {}).get("s2:nodata_pixel_percentage"), 0.0) < 75.0
                    ]
                    high_nodata = [f for f in features if f not in low_nodata]
                    return low_nodata + high_nodata
        except Exception as e:
            print(f"STAC search error (cloud={cloud_limit}): {e}")
    return []


def find_best_scene(lat, lng, max_cloud=35):
    """Finds the most recent cloud-free Sentinel-2 scene over a given location."""
    candidates = find_candidate_scenes(lat, lng, max_cloud=max_cloud)
    return candidates[0] if candidates else None


def sample_point(lng, lat, item_id, token, boa_offset=-1000.0):
    """Sample real Sentinel-2 BOA reflectance for a single lat/lng coordinate."""
    assets = "assets=B02&assets=B03&assets=B04&assets=B05&assets=B08&assets=B11"
    active_token = token
    for attempt in range(2):
        url = (
            f"https://planetarycomputer.microsoft.com/api/data/v1/item/point/"
            f"{lng},{lat}?collection=sentinel-2-l2a&item={item_id}&{assets}&token={active_token}"
        )
        try:
            resp = requests.get(url, timeout=6)
            if resp.status_code in (401, 403) and attempt == 0:
                invalidate_pc_token()
                refreshed = get_pc_token(force_refresh=True)
                if refreshed:
                    active_token = refreshed
                    continue
                return None
            if resp.status_code != 200:
                return None

            payload = resp.json()
            vals = payload.get("values", [])
            band_names = payload.get("band_names", [])
            if len(vals) < len(REQUIRED_BANDS):
                return None

            raw_by_band = {}
            if len(band_names) == len(vals):
                for bname, val in zip(band_names, vals):
                    band_key = str(bname).split("_")[0]
                    raw_by_band[band_key] = val
            else:
                for band_key, val in zip(REQUIRED_BANDS, vals):
                    raw_by_band[band_key] = val

            scale = 10000.0
            result = {}
            for band_key in REQUIRED_BANDS:
                raw_val = raw_by_band.get(band_key)
                if raw_val is None:
                    return None
                raw_f = float(raw_val)
                # Sentinel-2 L2A nodata is 0
                if not math.isfinite(raw_f) or raw_f <= 0.0:
                    return None
                reflectance = (raw_f + boa_offset) / scale
                result[band_key] = max(0.0001, reflectance)
            return result
        except Exception as e:
            print(f"Point sample error at ({lat},{lng}): {e}")
            return None
    return None

def _point_in_polygon(lat, lng, polygon_coords, tol=1e-12):
    """Ray-casting point-in-polygon check with boundary inclusion for [lat, lng] polygons."""
    n = len(polygon_coords)
    if n < 3:
        return False

    inside = False
    for i in range(n):
        lat1, lng1 = polygon_coords[i]
        lat2, lng2 = polygon_coords[(i + 1) % n]

        # Check if point lies on the segment [(lat1, lng1), (lat2, lng2)]
        cross = (lat - lat1) * (lng2 - lng1) - (lng - lng1) * (lat2 - lat1)
        if abs(cross) <= tol * (abs(lat2 - lat1) + abs(lng2 - lng1) + 1.0):
            if (
                min(lat1, lat2) - tol <= lat <= max(lat1, lat2) + tol
                and min(lng1, lng2) - tol <= lng <= max(lng1, lng2) + tol
            ):
                return True

        # Standard ray-casting along +lng direction
        if (lat1 > lat) != (lat2 > lat):
            x_intersect = (lng2 - lng1) * (lat - lat1) / (lat2 - lat1) + lng1
            if lng < x_intersect:
                inside = not inside

    return inside


def compute_indices(bands):
    """Compute NDVI, NDWI (legacy B08/B11 alias), NDWI_MCFEETERS, NDMI, NDRE, SAVI."""
    eps = 1e-6
    b3, b4, b5, b8, b11 = bands["B03"], bands["B04"], bands["B05"], bands["B08"], bands["B11"]
    ndmi = round(float(np.clip((b8 - b11) / (b8 + b11 + eps), -1, 1)), 3)
    return {
        "NDVI": round(float(np.clip((b8 - b4) / (b8 + b4 + eps), -1, 1)), 3),
        # Legacy field preserved for frontend/client compatibility; mathematically NDMI (B08/B11).
        "NDWI": ndmi,
        "NDWI_MCFEETERS": round(float(np.clip((b3 - b8) / (b3 + b8 + eps), -1, 1)), 3),
        "NDMI": ndmi,
        "NDRE": round(float(np.clip((b8 - b5) / (b8 + b5 + eps), -1, 1)), 3),
        "SAVI": round(float(np.clip(1.5 * (b8 - b4) / (b8 + b4 + 0.5 + eps), -1, 1)), 3),
    }

# ─── Routes ────────────────────────────────────────────────────────────────────

@app.route('/')
def serve_index():
    return send_from_directory('.', 'index.html')

@app.route('/api/health')
def health():
    token = get_pc_token()
    return jsonify({
        "status": "healthy",
        "service": "CropShield Real Sentinel-2 Engine v3.2",
        "stac": "Microsoft Planetary Computer / ESA Copernicus",
        "token_active": bool(token)
    })

@app.route('/api/real-satellite-layer')
def real_satellite_layer():
    """Returns Leaflet tile URL template for real Sentinel-2 spectral index visualization."""
    lat = request.args.get('lat', default=30.6895, type=float)
    lng = request.args.get('lng', default=76.0482, type=float)
    layer = request.args.get('layer', default='ndvi').strip().lower()

    if not _is_valid_lat_lng(lat, lng):
        return jsonify({"status": "error", "message": "Invalid lat/lng coordinates"}), 400

    valid_layers = {"ndvi", "ndwi", "ndwi_mcfeeters", "ndmi", "ndre", "savi", "nir", "rgb"}
    if layer not in valid_layers:
        return jsonify({"status": "error", "message": f"Unsupported layer '{layer}'"}), 400

    token = get_pc_token()
    if not token:
        return jsonify({"status": "error", "message": "Satellite authentication unavailable"}), 503

    scene = find_best_scene(lat, lng)
    if not scene:
        return jsonify({"status": "error", "message": "No Sentinel-2 imagery found for this location"}), 404

    item_id = scene["id"]
    props = scene.get("properties", {})
    boa_offset = get_boa_offset(scene)
    base = (
        f"https://planetarycomputer.microsoft.com/api/data/v1/item/tiles/"
        f"WebMercatorQuad/{{z}}/{{x}}/{{y}}@1x?collection=sentinel-2-l2a"
        f"&item={item_id}&format=png&token={token}"
    )

    if boa_offset < 0:
        denom_offset = "-2000"
        savi_offset = "%2B3000"
        nir_rescale = "1000,5000"
    else:
        denom_offset = ""
        savi_offset = "%2B5000"
        nir_rescale = "0,4000"

    layer_map = {
        "ndvi": f"{base}&asset_as_band=True&expression=(B08-B04)%2F(B08%2BB04{denom_offset})&rescale=-0.1,0.9&colormap_name=rdylgn",
        "ndwi": f"{base}&asset_as_band=True&expression=(B08-B11)%2F(B08%2BB11{denom_offset})&rescale=-0.2,0.8&colormap_name=blues",
        "ndmi": f"{base}&asset_as_band=True&expression=(B08-B11)%2F(B08%2BB11{denom_offset})&rescale=-0.2,0.8&colormap_name=blues",
        "ndwi_mcfeeters": f"{base}&asset_as_band=True&expression=(B03-B08)%2F(B03%2BB08{denom_offset})&rescale=-0.6,0.6&colormap_name=blues",
        "ndre": f"{base}&asset_as_band=True&expression=(B08-B05)%2F(B08%2BB05{denom_offset})&rescale=-0.1,0.8&colormap_name=viridis",
        "savi": f"{base}&asset_as_band=True&expression=1.5*(B08-B04)%2F(B08%2BB04{savi_offset})&rescale=0.0,0.8&colormap_name=rdylgn",
        "nir":  f"{base}&assets=B08&assets=B04&assets=B03&rescale={nir_rescale}",
        "rgb":  f"{base}&assets=visual",
    }

    return jsonify({
        "status": "success",
        "scene_id": item_id,
        "datetime": props.get("datetime", ""),
        "cloud_cover": round(_safe_float(props.get("eo:cloud_cover"), 0.0), 1),
        "platform": props.get("platform") or "Sentinel-2",
        "tile_url": layer_map[layer],
        "bounds": scene.get("bbox")
    })


def _sample_scene_grid(polygon_coords, grid_n, item_id, token, boa_offset):
    """Samples an NxN grid filtered strictly to points inside polygon_coords."""
    lats = [p[0] for p in polygon_coords]
    lngs = [p[1] for p in polygon_coords]
    min_lat, max_lat = min(lats), max(lats)
    min_lng, max_lng = min(lngs), max(lngs)

    lat_pad = (max_lat - min_lat) * 0.1
    lng_pad = (max_lng - min_lng) * 0.1
    # Descending latitude so row 0 is North (matches canvas top row in frontend)
    lat_steps = np.linspace(max_lat - lat_pad, min_lat + lat_pad, grid_n)
    lng_steps = np.linspace(min_lng + lng_pad, max_lng - lng_pad, grid_n)

    grid_tasks = []
    for r_idx, lat in enumerate(lat_steps):
        for c_idx, lng in enumerate(lng_steps):
            lat_f, lng_f = float(lat), float(lng)
            if _point_in_polygon(lat_f, lng_f, polygon_coords):
                grid_tasks.append((r_idx, c_idx, lat_f, lng_f))

    if not grid_tasks:
        empty_matrix = [[None for _ in range(grid_n)] for _ in range(grid_n)]
        return empty_matrix, [], [], [], [], []

    grid_results = {}

    def fetch_cell(task):
        r_idx, c_idx, lat, lng = task
        bands = sample_point(lng, lat, item_id, token, boa_offset=boa_offset)
        if bands:
            ind = compute_indices(bands)
            health_class = classify_ndvi_health(ind.get("NDVI"))
            return (r_idx, c_idx, {
                "lat": round(lat, 5),
                "lng": round(lng, 5),
                "bands": {k: round(v, 4) for k, v in bands.items()},
                "indices": ind,
                "health_class": health_class,
            }, bands)
        return (r_idx, c_idx, None, None)

    with ThreadPoolExecutor(max_workers=10) as executor:
        futures = {executor.submit(fetch_cell, task): task for task in grid_tasks}
        for future in as_completed(futures):
            r_idx, c_idx, cell_data, raw_bands = future.result()
            grid_results[(r_idx, c_idx)] = (cell_data, raw_bands)

    grid_matrix = []
    all_ndvi, all_ndwi, all_ndmi, all_ndwi_mcfeeters = [], [], [], []
    valid_raw_bands = []

    for r_idx in range(grid_n):
        row = []
        for c_idx in range(grid_n):
            cell, raw_bands = grid_results.get((r_idx, c_idx), (None, None))
            if cell:
                row.append(cell)
                all_ndvi.append(cell["indices"]["NDVI"])
                all_ndwi.append(cell["indices"]["NDWI"])
                all_ndmi.append(cell["indices"]["NDMI"])
                all_ndwi_mcfeeters.append(cell["indices"]["NDWI_MCFEETERS"])
                valid_raw_bands.append(raw_bands)
            else:
                row.append(None)
        grid_matrix.append(row)

    return grid_matrix, all_ndvi, all_ndwi, all_ndmi, all_ndwi_mcfeeters, valid_raw_bands


@app.route('/api/analyze-field-grid', methods=['POST'])
def analyze_field_grid():
    """
    Real multi-point grid analysis:
    1. Divides polygon bbox into an NxN grid
    2. Samples REAL Sentinel-2 reflectance at each grid cell center
    3. Returns per-cell NDVI/NDWI values for the canvas heatmap overlay
    4. Also returns aggregate metrics (mean, std, zonal distribution)
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"status": "error", "message": "Invalid JSON request body"}), 400

    # polygon points: list of [lat, lng]
    polygon = data.get('polygon')
    if not isinstance(polygon, list) or len(polygon) < 3:
        return jsonify({"status": "error", "message": "polygon must be a list of >= 3 [lat, lng] points"}), 400

    parsed_polygon = []
    for pt in polygon:
        if not isinstance(pt, (list, tuple)) or len(pt) < 2 or not _is_valid_lat_lng(pt[0], pt[1]):
            return jsonify({"status": "error", "message": "Invalid coordinate in polygon"}), 400
        parsed_polygon.append((float(pt[0]), float(pt[1])))

    try:
        grid_n = int(data.get('grid_n', 6))  # NxN grid (6x6 = 36 real satellite samples)
    except (TypeError, ValueError):
        return jsonify({"status": "error", "message": "grid_n must be an integer"}), 400
    if grid_n < 1 or grid_n > 12:
        return jsonify({"status": "error", "message": "grid_n must be between 1 and 12"}), 400

    lats = [p[0] for p in parsed_polygon]
    lngs = [p[1] for p in parsed_polygon]
    min_lat, max_lat = min(lats), max(lats)
    min_lng, max_lng = min(lngs), max(lngs)
    centroid_lat = sum(lats) / len(lats)
    centroid_lng = sum(lngs) / len(lngs)

    token = get_pc_token()
    if not token:
        return jsonify({"status": "error", "message": "Satellite authentication unavailable"}), 503

    candidates = find_candidate_scenes(centroid_lat, centroid_lng)
    if not candidates:
        return jsonify({"status": "error", "message": "No Sentinel-2 imagery found for this area"}), 404

    selected_scene = None
    grid_matrix = None
    all_ndvi, all_ndwi, all_ndmi, all_ndwi_mcfeeters, valid_raw_bands = [], [], [], [], []
    boa_offset = -1000.0

    for candidate in candidates[:3]:
        item_id = candidate["id"]
        cand_offset = get_boa_offset(candidate)
        cand_matrix, cand_ndvi, cand_ndwi, cand_ndmi, cand_ndwi_mc, cand_raw = _sample_scene_grid(
            parsed_polygon, grid_n, item_id, token, cand_offset
        )
        if cand_ndvi:
            selected_scene = candidate
            grid_matrix = cand_matrix
            all_ndvi = cand_ndvi
            all_ndwi = cand_ndwi
            all_ndmi = cand_ndmi
            all_ndwi_mcfeeters = cand_ndwi_mc
            valid_raw_bands = cand_raw
            boa_offset = cand_offset
            break

    if not selected_scene or not all_ndvi:
        return jsonify({
            "status": "error",
            "message": "No valid Sentinel-2 reflectance data available inside the selected polygon"
        }), 404

    item_id = selected_scene["id"]
    props = selected_scene.get("properties", {})

    avg_ndvi = float(np.mean(all_ndvi))
    avg_ndwi = float(np.mean(all_ndwi))
    avg_ndmi = float(np.mean(all_ndmi))
    avg_ndwi_mcfeeters = float(np.mean(all_ndwi_mcfeeters))
    min_ndvi = float(np.min(all_ndvi))
    max_ndvi = float(np.max(all_ndvi))

    total_cells = grid_n * grid_n
    valid_cells = len(all_ndvi)
    excluded_cells = total_cells - valid_cells

    classes = [classify_ndvi_health(v) for v in all_ndvi]
    healthy_count = sum(1 for c in classes if c == "healthy")
    moderate_count = sum(1 for c in classes if c == "moderate")
    stressed_count = sum(1 for c in classes if c == "stressed")

    healthy_pct = round(healthy_count / valid_cells * 100, 1)
    moderate_pct = round(moderate_count / valid_cells * 100, 1)
    if healthy_pct + moderate_pct > 100.0:
        moderate_pct = round(100.0 - healthy_pct, 1)
    stressed_pct = max(0.0, round(100.0 - healthy_pct - moderate_pct, 1))

    # Sample centroid only if inside polygon; otherwise average valid inside-polygon cells
    center_bands = None
    if _point_in_polygon(centroid_lat, centroid_lng, parsed_polygon):
        center_bands = sample_point(centroid_lng, centroid_lat, item_id, token, boa_offset=boa_offset)
    if not center_bands:
        center_bands = {
            band_key: float(np.mean([cell[band_key] for cell in valid_raw_bands]))
            for band_key in REQUIRED_BANDS
        }
    center_indices = compute_indices(center_bands)

    # Build advisory
    recommendations = []
    ndvi = center_indices["NDVI"]
    ndwi = center_indices["NDWI"]
    cloud_cover = round(_safe_float(props.get("eo:cloud_cover"), 0.0), 1)
    platform = props.get("platform") or "Sentinel-2"

    if ndvi >= 0.65:
        recommendations.append({
            "type": "success", "icon": "🌿",
            "title": "Optimal Photosynthetic Vigor",
            "detail": f"Real NDVI={ndvi:.3f} (NIR B08={center_bands['B08']:.3f}, Red B04={center_bands['B04']:.3f}). Dense healthy canopy confirmed by Sentinel-2."
        })
    elif ndvi >= 0.40:
        recommendations.append({
            "type": "info", "icon": "🌱",
            "title": "Moderate Crop Development",
            "detail": f"Real NDVI={ndvi:.3f}. Canopy developing — nitrogen top-dressing can improve leaf area index."
        })
    else:
        recommendations.append({
            "type": "warning", "icon": "⚠️",
            "title": "Vegetation Stress Detected",
            "detail": f"Real NDVI={ndvi:.3f}. Elevated Red-band reflectance indicates potential nutrient deficit or early pest pressure."
        })

    if ndwi < 0.40:
        recommendations.append({
            "type": "warning", "icon": "💧",
            "title": "Canopy Water Deficit (SWIR Elevated)",
            "detail": f"Real NDWI={ndwi:.3f} (SWIR B11={center_bands['B11']:.3f}). Canopy moisture is low. Irrigation of 30-40mm recommended within 48h."
        })
    else:
        recommendations.append({
            "type": "success", "icon": "💧",
            "title": "Adequate Plant Water Status",
            "detail": f"Real NDWI={ndwi:.3f}. SWIR absorption confirms satisfactory canopy hydration for current growth stage."
        })

    recommendations.append({
        "type": "info", "icon": "🛰️",
        "title": f"Sentinel-2 Scene: {platform} — Cloud {cloud_cover}%",
        "detail": f"Scene ID: {item_id[:32]}... | Acquisition: {props.get('datetime','')[:10]} | 10m Ground Sample Distance."
    })

    return jsonify({
        "status": "success",
        "scene": {
            "scene_id": item_id,
            "datetime": props.get("datetime", ""),
            "cloud_cover": cloud_cover,
            "platform": platform
        },
        "bbox": {
            "min_lat": round(min_lat, 5), "max_lat": round(max_lat, 5),
            "min_lng": round(min_lng, 5), "max_lng": round(max_lng, 5)
        },
        "centroid": {"lat": round(centroid_lat, 5), "lng": round(centroid_lng, 5)},
        "metrics": {
            "avg_ndvi": round(avg_ndvi, 3),
            "avg_ndwi": round(avg_ndwi, 3),
            "avg_ndmi": round(avg_ndmi, 3),
            "avg_ndwi_mcfeeters": round(avg_ndwi_mcfeeters, 3),
            "min_ndvi": round(min_ndvi, 3),
            "max_ndvi": round(max_ndvi, 3),
        },
        "center_bands": {f"B{k[1:]}_{v_name}": round(v, 4) for k, v, v_name in [
            ("B02", center_bands["B02"], "Blue"),
            ("B03", center_bands["B03"], "Green"),
            ("B04", center_bands["B04"], "Red"),
            ("B05", center_bands["B05"], "RedEdge"),
            ("B08", center_bands["B08"], "NIR"),
            ("B11", center_bands["B11"], "SWIR"),
        ]},
        "center_bands_raw": {k: round(v, 4) for k, v in center_bands.items()},
        "center_indices": center_indices,
        "zonal_distribution": {
            "healthy_pct": healthy_pct,
            "moderate_pct": moderate_pct,
            "stressed_pct": stressed_pct,
            "valid_cells": valid_cells,
            "excluded_cells": excluded_cells,
            "total_cells": total_cells,
            "thresholds": dict(HEALTH_THRESHOLDS),
        },
        "grid_n": grid_n,
        "grid_matrix": grid_matrix,  # NxN list-of-lists with real NDVI/NDWI per cell
        "recommendations": recommendations
    })

@app.route('/api/weather-advisory')
def weather_advisory():
    lat = request.args.get('lat', default=30.6895, type=float)
    lng = request.args.get('lng', default=76.0482, type=float)
    if not _is_valid_lat_lng(lat, lng):
        return jsonify({"status": "error", "message": "Invalid lat/lng coordinates"}), 400
    url = (
        f"https://api.open-meteo.com/v1/forecast?latitude={lat}&longitude={lng}"
        f"&current=temperature_2m,relative_humidity_2m,precipitation,wind_speed_10m,"
        f"soil_temperature_0_to_10cm,soil_moisture_0_to_10cm&timezone=auto"
    )
    try:
        resp = requests.get(url, timeout=4)
        if resp.status_code == 200:
            curr = resp.json().get("current") or {}
            return jsonify({
                "status": "success",
                "current": {
                    "temperature_2m": round(_safe_float(curr.get("temperature_2m"), 26.0), 1),
                    "relative_humidity_2m": int(_safe_float(curr.get("relative_humidity_2m"), 60)),
                    "precipitation": round(_safe_float(curr.get("precipitation"), 0.0), 1),
                    "wind_speed_10m": round(_safe_float(curr.get("wind_speed_10m"), 10.0), 1),
                    "soil_temperature_0_to_10cm": round(_safe_float(curr.get("soil_temperature_0_to_10cm"), 24.0), 1),
                    "soil_moisture_0_to_10cm": round(_safe_float(curr.get("soil_moisture_0_to_10cm"), 0.28), 3)
                }
            })
    except Exception as e:
        print(f"Weather error: {e}")
    return jsonify({
        "status": "fallback",
        "current": {
            "temperature_2m": 28.5, "relative_humidity_2m": 62,
            "precipitation": 0.0, "wind_speed_10m": 11.0,
            "soil_temperature_0_to_10cm": 24.5, "soil_moisture_0_to_10cm": 0.29
        }
    })


def _build_health_bar_chart(healthy_pct, moderate_pct, stressed_pct):
    """Creates a clean ReportLab vector horizontal bar chart for health distribution."""
    d = Drawing(500, 95)
    d.add(Rect(0, 0, 500, 95, fillColor=colors.HexColor("#f8fafc"), strokeColor=colors.HexColor("#cbd5e1"), strokeWidth=0.8, rx=4, ry=4))

    rows = [
        ("Healthy (NDVI >= 0.60)", healthy_pct, "#16a34a"),
        ("Moderate (0.35 - 0.59)", moderate_pct, "#eab308"),
        ("Stressed (NDVI < 0.35)", stressed_pct, "#dc2626"),
    ]
    bar_x = 155
    max_bar_w = 275
    y_positions = [65, 40, 15]

    for (label, pct, hex_col), y in zip(rows, y_positions):
        d.add(String(12, y + 4, label, fontName="Helvetica", fontSize=8.5, fillColor=colors.HexColor("#1e293b")))
        d.add(Rect(bar_x, y, max_bar_w, 14, fillColor=colors.HexColor("#e2e8f0"), strokeColor=None, rx=2, ry=2))
        fill_w = max(0.0, min(max_bar_w, max_bar_w * (_safe_float(pct, 0.0) / 100.0)))
        if fill_w > 0:
            d.add(Rect(bar_x, y, fill_w, 14, fillColor=colors.HexColor(hex_col), strokeColor=None, rx=2, ry=2))
        d.add(String(bar_x + max_bar_w + 8, y + 4, f"{_safe_float(pct, 0.0):.1f}%", fontName="Helvetica-Bold", fontSize=8.5, fillColor=colors.HexColor("#0f172a")))
    return d


def _build_field_heatmap_drawing(polygon_coords, grid_matrix, bbox, grid_n):
    """Renders the analyzed field polygon and real green/yellow/red grid cells."""
    w, h = 500, 210
    d = Drawing(w, h)
    d.add(Rect(0, 0, w, h, fillColor=colors.HexColor("#0f172a"), strokeColor=colors.HexColor("#334155"), strokeWidth=1, rx=6, ry=6))

    # Map area on left, legend on right
    map_x, map_y, map_w, map_h = 18, 22, 290, 168
    d.add(Rect(map_x, map_y, map_w, map_h, fillColor=colors.HexColor("#1e293b"), strokeColor=colors.HexColor("#475569"), strokeWidth=0.8))

    min_lat = _safe_float(bbox.get("min_lat"))
    max_lat = _safe_float(bbox.get("max_lat"))
    min_lng = _safe_float(bbox.get("min_lng"))
    max_lng = _safe_float(bbox.get("max_lng"))
    lat_span = max(1e-5, max_lat - min_lat)
    lng_span = max(1e-5, max_lng - min_lng)

    pad = 14
    draw_w = map_w - 2 * pad
    draw_h = map_h - 2 * pad
    cos_lat = max(0.2, math.cos(math.radians((min_lat + max_lat) / 2.0)))
    geo_w = lng_span * cos_lat
    geo_h = lat_span
    scale = min(draw_w / geo_w, draw_h / geo_h)
    offset_x = map_x + pad + (draw_w - geo_w * scale) / 2.0
    offset_y = map_y + pad + (draw_h - geo_h * scale) / 2.0

    def to_xy(lat_val, lng_val):
        px = offset_x + (lng_val - min_lng) * cos_lat * scale
        py = offset_y + (lat_val - min_lat) * scale
        return px, py

    step_lat = (lat_span * 0.8) / max(1, grid_n - 1) if grid_n > 1 else lat_span * 0.8
    step_lng = (lng_span * 0.8) / max(1, grid_n - 1) if grid_n > 1 else lng_span * 0.8
    half_lat = step_lat / 2.0
    half_lng = step_lng / 2.0

    color_map = {
        "healthy": "#00e676",
        "moderate": "#ffca28",
        "stressed": "#ff5252",
    }

    for row in grid_matrix:
        if not isinstance(row, list):
            continue
        for cell in row:
            if not isinstance(cell, dict):
                continue
            indices = cell.get("indices") or {}
            ndvi_val = indices.get("NDVI")
            hc = cell.get("health_class") or classify_ndvi_health(ndvi_val)
            if hc not in color_map:
                continue
            clat = _safe_float(cell.get("lat"))
            clng = _safe_float(cell.get("lng"))
            x0, y0 = to_xy(clat - half_lat, clng - half_lng)
            x1, y1 = to_xy(clat + half_lat, clng + half_lng)
            d.add(Rect(
                x0, y0, max(2.0, x1 - x0), max(2.0, y1 - y0),
                fillColor=colors.HexColor(color_map[hc]),
                strokeColor=colors.HexColor("#0f172a"),
                strokeWidth=0.5,
            ))

    # Draw polygon boundary if provided
    if isinstance(polygon_coords, list) and len(polygon_coords) >= 3:
        pts = []
        for pt in polygon_coords:
            if isinstance(pt, (list, tuple)) and len(pt) >= 2 and _is_valid_lat_lng(pt[0], pt[1]):
                px, py = to_xy(float(pt[0]), float(pt[1]))
                pts.extend([px, py])
        if len(pts) >= 6:
            d.add(RLPolygon(pts, fillColor=None, strokeColor=colors.HexColor("#ffffff"), strokeWidth=1.5))

    # North indicator & bounds
    d.add(String(map_x + map_w - 16, map_y + map_h - 14, "N^", fontName="Helvetica-Bold", fontSize=8.5, fillColor=colors.HexColor("#e2e8f0")))
    d.add(String(map_x, 8, f"Bounds: {min_lat:.4f}..{max_lat:.4f} N, {min_lng:.4f}..{max_lng:.4f} E", fontName="Helvetica", fontSize=7, fillColor=colors.HexColor("#94a3b8")))

    # Legend panel
    lx = 325
    d.add(String(lx, 174, "Health Classification Legend", fontName="Helvetica-Bold", fontSize=9.5, fillColor=colors.HexColor("#f8fafc")))
    legend_items = [
        ("#00e676", "Healthy (NDVI >= 0.60)"),
        ("#ffca28", "Moderate (0.35 - 0.59)"),
        ("#ff5252", "Stressed (NDVI < 0.35)"),
        ("#1e293b", "Unrendered (Outside / Nodata)"),
    ]
    ly = 148
    for hex_col, text in legend_items:
        d.add(Rect(lx, ly, 12, 12, fillColor=colors.HexColor(hex_col), strokeColor=colors.HexColor("#cbd5e1"), strokeWidth=0.6, rx=2, ry=2))
        d.add(String(lx + 18, ly + 3, text, fontName="Helvetica", fontSize=8, fillColor=colors.HexColor("#e2e8f0")))
        ly -= 24

    d.add(String(lx, 32, "White outline: Analyzed field boundary", fontName="Helvetica-Oblique", fontSize=7.2, fillColor=colors.HexColor("#94a3b8")))
    return d


def generate_crop_health_pdf(payload):
    """Builds the CropShield PDF assessment strictly from existing analysis data."""
    analysis = payload["analysis"]
    field = payload.get("field") if isinstance(payload.get("field"), dict) else {}
    polygon = payload.get("polygon") if isinstance(payload.get("polygon"), list) else []
    weather = payload.get("weather") if isinstance(payload.get("weather"), dict) else None

    scene = analysis.get("scene") or {}
    bbox = analysis.get("bbox") or {}
    centroid = analysis.get("centroid") or {}
    metrics = analysis.get("metrics") or {}
    center_indices = analysis.get("center_indices") or {}
    zonal = analysis.get("zonal_distribution") or {}
    grid_matrix = analysis.get("grid_matrix") or []
    grid_n = int(analysis.get("grid_n") or len(grid_matrix) or 1)

    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf,
        pagesize=letter,
        leftMargin=48,
        rightMargin=48,
        topMargin=42,
        bottomMargin=42,
        title="CropShield — Satellite-Based Crop Health Assessment",
    )

    styles = getSampleStyleSheet()
    title_style = ParagraphStyle(
        "CS_Title", parent=styles["Heading1"],
        fontName="Helvetica-Bold", fontSize=16, textColor=colors.HexColor("#14532d"),
        spaceAfter=4,
    )
    subtitle_style = ParagraphStyle(
        "CS_Subtitle", parent=styles["Normal"],
        fontName="Helvetica", fontSize=9, textColor=colors.HexColor("#475569"),
        spaceAfter=10,
    )
    h2_style = ParagraphStyle(
        "CS_H2", parent=styles["Heading2"],
        fontName="Helvetica-Bold", fontSize=11, textColor=colors.HexColor("#166534"),
        spaceBefore=10, spaceAfter=5,
    )
    body_style = ParagraphStyle(
        "CS_Body", parent=styles["Normal"],
        fontName="Helvetica", fontSize=8.8, leading=12.5, textColor=colors.HexColor("#1e293b"),
    )
    disclaimer_style = ParagraphStyle(
        "CS_Disclaimer", parent=styles["Normal"],
        fontName="Helvetica-Oblique", fontSize=8, leading=11.5, textColor=colors.HexColor("#475569"),
    )

    analyzed_at = payload.get("analyzed_at") or datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    field_name = str(field.get("name") or "Custom / Analyzed Field")
    crop_name = str(field.get("crop") or "Not specified")
    cloud_val = scene.get("cloud_cover")
    cloud_str = f"{cloud_val}%" if cloud_val is not None else "Unavailable"
    acq_date = str(scene.get("datetime") or "Unavailable")[:10]
    platform = str(scene.get("platform") or "Sentinel-2 L2A")
    scene_id = str(scene.get("scene_id") or "Unavailable")

    story = [
        Paragraph("CropShield — Satellite-Based Crop Health Assessment", title_style),
        Paragraph("Generated from Sentinel-2 L2A Bottom-of-Atmosphere (BOA) Surface Reflectance", subtitle_style),
        HRFlowable(width="100%", thickness=1, color=colors.HexColor("#bbf7d0"), spaceAfter=8),
    ]

    # A. Field Information
    story.append(Paragraph("A. Field Information", h2_style))
    cell_style = ParagraphStyle("CS_Cell", parent=styles["Normal"], fontName="Helvetica", fontSize=7.5, leading=9.5, textColor=colors.HexColor("#0f172a"))
    field_rows = [
        ["Field Name", Paragraph(field_name, cell_style), "Crop Type", Paragraph(crop_name, cell_style)],
        ["Centroid Coordinates", f"{centroid.get('lat', '--')} N, {centroid.get('lng', '--')} E", "Analysis Date/Time", str(analyzed_at)],
        ["Bounding Box", f"{bbox.get('min_lat', '--')}..{bbox.get('max_lat', '--')} N, {bbox.get('min_lng', '--')}..{bbox.get('max_lng', '--')} E", "Cloud Coverage", cloud_str],
        ["Satellite Source", platform, "Acquisition Date", acq_date],
        ["Scene Identifier", Paragraph(scene_id, cell_style), "Grid Resolution", f"{grid_n} x {grid_n} polygon-filtered"],
    ]
    t_field = Table(field_rows, colWidths=[95, 165, 95, 161])
    t_field.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (0, -1), colors.HexColor("#f0fdf4")),
        ("BACKGROUND", (2, 0), (2, -1), colors.HexColor("#f0fdf4")),
        ("FONTNAME", (0, 0), (0, -1), "Helvetica-Bold"),
        ("FONTNAME", (2, 0), (2, -1), "Helvetica-Bold"),
        ("FONTNAME", (1, 0), (1, -1), "Helvetica"),
        ("FONTNAME", (3, 0), (3, -1), "Helvetica"),
        ("FONTSIZE", (0, 0), (-1, -1), 8),
        ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cbd5e1")),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("TOPPADDING", (0, 0), (-1, -1), 4),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
    ]))
    story.append(t_field)

    # B. Vegetation Analysis
    story.append(Paragraph("B. Vegetation Analysis", h2_style))
    avg_ndvi = metrics.get("avg_ndvi", center_indices.get("NDVI", "--"))
    ndmi_val = metrics.get("avg_ndmi", center_indices.get("NDMI", center_indices.get("NDWI", "--")))
    mcfeeters_val = metrics.get("avg_ndwi_mcfeeters", center_indices.get("NDWI_MCFEETERS", "--"))
    ndre_val = center_indices.get("NDRE", "--")
    savi_val = center_indices.get("SAVI", "--")

    veg_rows = [
        ["Index", "Value", "Band Formula & Agronomic Meaning"],
        ["Average NDVI", f"{avg_ndvi}", "(B08 - B04) / (B08 + B04): Canopy greenness, biomass, and photosynthetic vigor."],
        ["NDMI (Moisture)", f"{ndmi_val}", "(B08 - B11) / (B08 + B11): Vegetation water content and canopy moisture stress."],
        ["McFeeters NDWI", f"{mcfeeters_val}", "(B03 - B08) / (B03 + B08): Surface/open-water sensitivity (negative over dense foliage)."],
        ["NDRE", f"{ndre_val}", "(B08 - B05) / (B08 + B05): Red-edge chlorophyll concentration and nitrogen status."],
        ["SAVI", f"{savi_val}", "1.5 * (B08 - B04) / (B08 + B04 + 0.5): Soil-adjusted vegetation vigor for sparse cover."],
    ]
    t_veg = Table(veg_rows, colWidths=[95, 55, 366])
    t_veg.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#166534")),
        ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
        ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
        ("FONTNAME", (0, 1), (0, -1), "Helvetica-Bold"),
        ("FONTSIZE", (0, 0), (-1, -1), 8),
        ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cbd5e1")),
        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#f8fafc")]),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("TOPPADDING", (0, 0), (-1, -1), 4),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
    ]))
    story.append(t_veg)

    # C. Field Health Distribution
    story.append(Paragraph("C. Field Health Distribution", h2_style))
    healthy_pct = zonal.get("healthy_pct", 0.0)
    moderate_pct = zonal.get("moderate_pct", 0.0)
    stressed_pct = zonal.get("stressed_pct", 0.0)
    valid_cells = zonal.get("valid_cells", "--")
    excluded_cells = zonal.get("excluded_cells", "--")
    total_cells = zonal.get("total_cells", "--")

    story.append(Paragraph(
        f"<b>Healthy:</b> {healthy_pct}% &nbsp;|&nbsp; "
        f"<b>Moderate:</b> {moderate_pct}% &nbsp;|&nbsp; "
        f"<b>Stressed:</b> {stressed_pct}% &nbsp;|&nbsp; "
        f"<b>Valid Grid Cells:</b> {valid_cells} &nbsp;|&nbsp; "
        f"<b>Excluded Cells:</b> {excluded_cells} (of {total_cells})",
        body_style,
    ))
    story.append(Spacer(1, 5))
    story.append(_build_health_bar_chart(healthy_pct, moderate_pct, stressed_pct))

    # D. Field Heatmap
    story.append(KeepTogether([
        Paragraph("D. Field Heatmap (Analyzed Polygon & Health Grid)", h2_style),
        _build_field_heatmap_drawing(polygon, grid_matrix, bbox, grid_n),
    ]))

    # E. Weather Information
    story.append(Paragraph("E. Weather Information", h2_style))
    if weather and weather.get("status") == "success" and isinstance(weather.get("current"), dict):
        w = weather["current"]
        w_rows = [
            ["Air Temperature", f"{w.get('temperature_2m', '--')} C", "Relative Humidity", f"{w.get('relative_humidity_2m', '--')}%"],
            ["Soil Moisture (0-10cm)", f"{w.get('soil_moisture_0_to_10cm', '--')} m3/m3", "Precipitation", f"{w.get('precipitation', '--')} mm"],
            ["Wind Speed (10m)", f"{w.get('wind_speed_10m', '--')} km/h", "Soil Temp (0-10cm)", f"{w.get('soil_temperature_0_to_10cm', '--')} C"],
        ]
        t_w = Table(w_rows, colWidths=[115, 145, 115, 141])
        t_w.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (0, -1), colors.HexColor("#eff6ff")),
            ("BACKGROUND", (2, 0), (2, -1), colors.HexColor("#eff6ff")),
            ("FONTNAME", (0, 0), (0, -1), "Helvetica-Bold"),
            ("FONTNAME", (2, 0), (2, -1), "Helvetica-Bold"),
            ("FONTSIZE", (0, 0), (-1, -1), 8),
            ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cbd5e1")),
            ("TOPPADDING", (0, 0), (-1, -1), 4),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
        ]))
        story.append(t_w)
    else:
        story.append(Paragraph(
            "Weather data was unavailable at the time of this analysis. No weather measurements were invented or substituted.",
            body_style,
        ))

    # F. Disclaimer
    story.append(Paragraph("F. Disclaimer", h2_style))
    story.append(Paragraph(
        "The NDVI-based health categories (Healthy, Moderate, Stressed) shown in this report are approximate indicators "
        "of vegetation condition derived from Sentinel-2 surface reflectance. Satellite spectral indices alone cannot "
        "diagnose plant diseases, identify specific pests, or determine exact crop yield. Always verify field conditions "
        "with on-site agronomic inspection before making treatment decisions.",
        disclaimer_style,
    ))

    doc.build(story)
    buf.seek(0)
    return buf


@app.route('/api/generate-report', methods=['POST'])
def generate_report():
    """Generates a downloadable PDF report from an existing successful analysis."""
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"status": "error", "message": "Invalid JSON request body"}), 400

    analysis = payload.get("analysis")
    if not isinstance(analysis, dict) or analysis.get("status") != "success":
        return jsonify({"status": "error", "message": "A valid successful analysis result is required"}), 400

    required_sections = ("scene", "zonal_distribution", "grid_matrix")
    if any(not isinstance(analysis.get(k), (dict, list)) for k in required_sections):
        return jsonify({"status": "error", "message": "Analysis payload is missing required fields"}), 400

    if not analysis.get("grid_matrix"):
        return jsonify({"status": "error", "message": "Analysis grid_matrix cannot be empty"}), 400

    try:
        pdf_buf = generate_crop_health_pdf(payload)
        field = payload.get("field") if isinstance(payload.get("field"), dict) else {}
        raw_name = str(field.get("name") or "Field")
        slug = re.sub(r"[^A-Za-z0-9_-]+", "_", raw_name).strip("_")[:40] or "Field"
        date_part = str((analysis.get("scene") or {}).get("datetime") or datetime.now(timezone.utc).strftime("%Y-%m-%d"))[:10]
        filename = f"CropShield_Report_{slug}_{date_part}.pdf"
        return send_file(
            pdf_buf,
            mimetype="application/pdf",
            as_attachment=True,
            download_name=filename,
        )
    except Exception as e:
        print(f"PDF generation error: {e}")
        return jsonify({"status": "error", "message": "Failed to generate PDF report"}), 500

if __name__ == "__main__":
    print("CropShield Real Satellite Server v3.2 -> http://127.0.0.1:8000")
    app.run(host="0.0.0.0", port=8000, debug=False)
