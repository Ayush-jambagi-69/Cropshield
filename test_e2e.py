import requests, json

BASE = "http://127.0.0.1:8000"

# Test 1: Health
r = requests.get(f"{BASE}/api/health")
print("Health:", r.json())

# Test 2: Grid analysis for Punjab (preset polygon)
punjab_polygon = [
    [30.6930, 76.0443],
    [30.6932, 76.0521],
    [30.6860, 76.0525],
    [30.6858, 76.0447],
]
r = requests.post(f"{BASE}/api/analyze-field-grid",
                  json={"polygon": punjab_polygon, "grid_n": 4})
d = r.json()
print("\nPunjab Grid Analysis:")
print(f"  Status: {d['status']}")
print(f"  Scene: {d['scene']['scene_id'][:30]}...")
print(f"  Platform: {d['scene']['platform']} | Cloud: {d['scene']['cloud_cover']}%")
print(f"  Center NDVI: {d['center_indices']['NDVI']} | NDWI: {d['center_indices']['NDWI']}")
print(f"  Avg NDVI (grid): {d['metrics']['avg_ndvi']} | Min: {d['metrics']['min_ndvi']} | Max: {d['metrics']['max_ndvi']}")
print(f"  Zonal: Healthy={d['zonal_distribution']['healthy_pct']}% Moderate={d['zonal_distribution']['moderate_pct']}% Stressed={d['zonal_distribution']['stressed_pct']}%")
print(f"  Grid matrix rows returned: {len(d['grid_matrix'])} x {len(d['grid_matrix'][0])}")
print(f"  Sample cell [0][0]: {d['grid_matrix'][0][0]}")

# Test 3: Grid analysis for Karnatka (different location → different real values)
karnataka_polygon = [
    [13.4145, 75.7264],
    [13.4147, 75.7304],
    [13.4105, 75.7306],
    [13.4103, 75.7266],
]
r2 = requests.post(f"{BASE}/api/analyze-field-grid",
                   json={"polygon": karnataka_polygon, "grid_n": 4})
d2 = r2.json()
print("\nKarnataka Grid Analysis:")
print(f"  Status: {d2['status']}")
print(f"  Center NDVI: {d2['center_indices']['NDVI']} | NDWI: {d2['center_indices']['NDWI']}")
print(f"  Avg NDVI: {d2['metrics']['avg_ndvi']}")
print(f"  Zonal: Healthy={d2['zonal_distribution']['healthy_pct']}%")
print(f"\n  → NDVI difference (Punjab vs Karnataka): {abs(d['center_indices']['NDVI'] - d2['center_indices']['NDVI']):.3f}")
