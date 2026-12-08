import requests

token = requests.get('https://planetarycomputer.microsoft.com/api/sas/v1/token/sentinel-2-l2a').json()['token']
item_id = 'S2C_MSIL2A_20260920T052651_R105_T43RFQ_20260920T102311'

# Grid of 4 points around Punjab Khanna area
pts = [
    (30.6895, 76.0482),  # Center
    (30.6910, 76.0510),  # NE
    (30.6875, 76.0520),  # SE
    (30.6860, 76.0470),  # SW
]

for lat, lng in pts:
    url = f"https://planetarycomputer.microsoft.com/api/data/v1/item/point/{lng},{lat}?collection=sentinel-2-l2a&item={item_id}&assets=B04&assets=B08&assets=B11&token={token}"
    r = requests.get(url, timeout=6)
    if r.status_code == 200:
        vals = r.json().get('values', [])
        if len(vals) >= 3:
            b4, b8, b11 = vals[0]/10000, vals[1]/10000, vals[2]/10000
            ndvi = (b8 - b4) / (b8 + b4 + 1e-6)
            ndwi = (b8 - b11) / (b8 + b11 + 1e-6)
            print(f"Lat:{lat} Lng:{lng} -> B4:{b4:.3f} B8:{b8:.3f} B11:{b11:.3f} NDVI:{ndvi:.3f} NDWI:{ndwi:.3f}")
        else:
            print(f"Lat:{lat} Lng:{lng} -> Bad values: {vals}")
    else:
        print(f"Lat:{lat} Lng:{lng} -> HTTP {r.status_code}")
