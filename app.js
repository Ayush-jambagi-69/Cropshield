// CropShield - Real Sentinel-2 Multi-Spectral Precision Agriculture System v3.2
// Fetches real satellite data, renders real canvas heatmap, updates dashboard with per-field real values

document.addEventListener('DOMContentLoaded', () => {

    // ─── 1. Region Presets ────────────────────────────────────────────────────
    const regionPresets = {
        punjab: {
            name: "Punjab Wheat Belt (Khanna)",
            lat: 30.6895, lng: 76.0482,
            crop: "Wheat (Rabi Season)", areaAcres: 14.2, areaM2: 57460
        },
        maharashtra: {
            name: "Maharashtra Sugarcane (Sangli)",
            lat: 16.8342, lng: 74.5821,
            crop: "Sugarcane (Perennial)", areaAcres: 18.6, areaM2: 75270
        },
        karnataka: {
            name: "Karnataka Coffee & Plantation (Chikmagalur)",
            lat: 13.4125, lng: 75.7284,
            crop: "Coffee & Plantation", areaAcres: 9.8, areaM2: 39660
        },
        up: {
            name: "Uttar Pradesh Rice Paddy (Basti)",
            lat: 26.8152, lng: 83.2458,
            crop: "Rice Paddy (Kharif)", areaAcres: 11.5, areaM2: 46540
        }
    };

    // ─── 2. App State ─────────────────────────────────────────────────────────
    let currentFarm = { ...regionPresets.punjab };
    let activeLayer = 'ndvi';
    let currentOpacity = 0.85;
    let isDrawingMode = false;
    let drawPoints = [];
    let drawMarkers = [];
    let drawPolyline = null;
    let currentPolygonCoords = null; // [[lat,lng], ...]  null = use default preset polygon

    // Leaflet layers
    let farmBorderLayer = null;
    let canvasHeatmapLayer = null;   // Our real-data canvas heatmap overlay
    let realSatTileLayer = null;     // Full scene tile layer for reference

    // ─── 3. DOM refs ──────────────────────────────────────────────────────────
    const $ = id => document.getElementById(id);
    const regionSelect = $('region-select');
    const scanBtn = $('scan-field-btn');
    const resetBtn = $('reset-field-btn');
    const drawBtn = $('draw-mode-btn');
    const drawToast = $('draw-toast');
    const finishDrawBtn = $('finish-draw-btn');
    const cancelDrawBtn = $('cancel-draw-btn');
    const searchInput = $('geo-search-input');
    const searchBtn = $('geo-search-btn');
    const opacitySlider = $('layer-opacity-slider');
    const opacityValText = $('opacity-val-text');
    const layerBtns = document.querySelectorAll('.layer-btn');

    // ─── 4. Initialise Leaflet Map ────────────────────────────────────────────
    const map = L.map('satellite-map', {
        center: [currentFarm.lat, currentFarm.lng],
        zoom: 15, maxZoom: 18
    });

    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
        attribution: 'Tiles &copy; Esri | Sentinel-2 &copy; ESA',
        maxZoom: 18
    }).addTo(map);

    // ─── 5. Chart.js ─────────────────────────────────────────────────────────
    const phenologyChart = new Chart($('phenology-chart').getContext('2d'), {
        type: 'line',
        data: {
            labels: [],
            datasets: [
                {
                    label: 'Real NDVI',
                    data: [],
                    borderColor: '#00e676',
                    backgroundColor: 'rgba(0,230,118,0.1)',
                    borderWidth: 2.5, fill: true, tension: 0.35,
                    pointRadius: 4, pointBackgroundColor: '#00e676'
                },
                {
                    label: 'Real NDWI',
                    data: [],
                    borderColor: '#00b0ff',
                    backgroundColor: 'rgba(0,176,255,0.06)',
                    borderWidth: 2, borderDash: [4, 4], fill: false, tension: 0.35,
                    pointRadius: 3, pointBackgroundColor: '#00b0ff'
                }
            ]
        },
        options: {
            responsive: true, maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { labels: { color: '#8899aa', font: { family: 'Outfit', size: 10 }, boxWidth: 12 } },
                tooltip: { backgroundColor: 'rgba(13,18,25,0.9)' }
            },
            scales: {
                x: { grid: { color: 'rgba(255,255,255,0.05)' }, ticks: { color: '#8899aa', font: { size: 9 } } },
                y: { min: -0.1, max: 1.0, grid: { color: 'rgba(255,255,255,0.05)' }, ticks: { color: '#8899aa', font: { size: 9 } } }
            }
        }
    });

    // ─── 6. Polygon geometry helpers ─────────────────────────────────────────
    function getPresetPolygon(farm) {
        const d = 0.0035;
        return [
            [farm.lat + d,      farm.lng - d * 1.1],
            [farm.lat + d * 1.2, farm.lng + d * 0.9],
            [farm.lat - d * 0.8, farm.lng + d * 1.2],
            [farm.lat - d * 1.1, farm.lng - d * 0.8]
        ];
    }

    function getActivePolygon() {
        return currentPolygonCoords || getPresetPolygon(currentFarm);
    }

    function polygonCentroid(coords) {
        const lat = coords.reduce((s, p) => s + p[0], 0) / coords.length;
        const lng = coords.reduce((s, p) => s + p[1], 0) / coords.length;
        return { lat, lng };
    }

    function polygonAreaM2(coords) {
        if (coords.length < 3) return 0;
        let total = 0;
        const R = 6378137, rad = Math.PI / 180;
        for (let i = 0; i < coords.length; i++) {
            const j = (i + 1) % coords.length;
            const [la1, lo1] = [coords[i][0] * rad, coords[i][1] * rad];
            const [la2, lo2] = [coords[j][0] * rad, coords[j][1] * rad];
            total += (lo2 - lo1) * (2 + Math.sin(la1) + Math.sin(la2));
        }
        return Math.abs(total * R * R / 2);
    }

    // ─── 7. Render farm boundary polygon ─────────────────────────────────────
    function renderBorder(coords) {
        if (farmBorderLayer) map.removeLayer(farmBorderLayer);
        farmBorderLayer = L.polygon(coords, {
            color: '#00e676', weight: 2.5, dashArray: '5,5',
            fillColor: 'transparent', fillOpacity: 0
        }).addTo(map);
        map.fitBounds(farmBorderLayer.getBounds(), { padding: [40, 40] });
    }

    // ─── 8. Canvas heatmap from REAL grid data ────────────────────────────────
    function ndviToColor(ndvi, layer) {
        if (layer === 'ndwi') {
            // Dry-orange → Yellow → Blue
            if (ndvi < 0.20) return [230, 80, 0];
            if (ndvi < 0.40) return [255, 200, 0];
            const t = Math.min(1, (ndvi - 0.40) / 0.50);
            return [Math.round(0 + (1 - t) * 60), Math.round(160 + t * 80), 255];
        }
        // NDVI: Red → Yellow → Green
        if (ndvi < 0.20) return [210, 0, 0];
        if (ndvi < 0.40) {
            const t = (ndvi - 0.20) / 0.20;
            return [210, Math.round(t * 200), 0];
        }
        if (ndvi < 0.60) {
            const t = (ndvi - 0.40) / 0.20;
            return [Math.round(210 - t * 210), 200, 0];
        }
        const t = Math.min(1, (ndvi - 0.60) / 0.35);
        return [0, Math.round(200 + t * 55), Math.round(t * 50)];
    }

    function buildCanvasHeatmap(gridMatrix, gridN, bounds, layer) {
        const canvas = document.createElement('canvas');
        canvas.width = gridN;
        canvas.height = gridN;
        const ctx = canvas.getContext('2d');
        const img = ctx.createImageData(gridN, gridN);

        for (let r = 0; r < gridN; r++) {
            for (let c = 0; c < gridN; c++) {
                const cell = gridMatrix[r] && gridMatrix[r][c];
                const val = cell
                    ? (layer === 'ndwi' ? cell.indices.NDWI : cell.indices.NDVI)
                    : 0.3;
                const [red, grn, blu] = ndviToColor(val, layer);
                const idx = (r * gridN + c) * 4;
                img.data[idx] = red;
                img.data[idx + 1] = grn;
                img.data[idx + 2] = blu;
                img.data[idx + 3] = cell ? 200 : 80;
            }
        }
        ctx.putImageData(img, 0, 0);

        if (canvasHeatmapLayer) map.removeLayer(canvasHeatmapLayer);
        canvasHeatmapLayer = L.imageOverlay(canvas.toDataURL(), bounds, {
            opacity: currentOpacity, interactive: false
        }).addTo(map);
        canvasHeatmapLayer.bringToFront();
        if (farmBorderLayer) farmBorderLayer.bringToFront();
    }

    // ─── 9. Load real satellite TILE layer (full-scene spectral reference) ────
    async function loadSatTileLayer() {
        const centroid = polygonCentroid(getActivePolygon());
        try {
            const r = await fetch(`/api/real-satellite-layer?lat=${centroid.lat}&lng=${centroid.lng}&layer=${activeLayer}`);
            const d = await r.json();
            if (d.status === 'success' && d.tile_url) {
                if (realSatTileLayer) map.removeLayer(realSatTileLayer);
                realSatTileLayer = L.tileLayer(d.tile_url, {
                    attribution: 'Copernicus Sentinel-2 © ESA',
                    opacity: 0.0,   // Keep this invisible — we show our clipped canvas instead
                    maxZoom: 18
                }).addTo(map);
                // Update telemetry
                $('telem-scene-id').innerText = d.scene_id.slice(0, 22) + '…';
                $('telem-scene-id').title = d.scene_id;
                $('telem-date').innerText = d.datetime.slice(0, 10);
                $('telem-cloud').innerText = `${d.cloud_cover}%`;
                $('status-text-val').innerText = `${d.platform} Live`;
            }
        } catch (e) {
            console.warn('Tile layer load error:', e);
        }
        updateLegendUI();
    }

    // ─── 10. Core field analysis: calls grid API, updates heatmap + dashboard ─
    async function analyzeField() {
        const polygon = getActivePolygon();
        const centroid = polygonCentroid(polygon);
        scanBtn.innerText = '🛰️ Fetching Satellite Grid…';

        try {
            const [gridResp, weatherResp] = await Promise.all([
                fetch('/api/analyze-field-grid', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ polygon, grid_n: 6 })
                }),
                fetch(`/api/weather-advisory?lat=${centroid.lat}&lng=${centroid.lng}`)
            ]);

            const gridData = await gridResp.json();
            const weatherData = await weatherResp.json();

            if (gridData.status !== 'success') {
                console.error('Grid analysis failed:', gridData.message);
                scanBtn.innerHTML = '🛰️ Refresh Satellite Scene';
                return;
            }

            // Build heatmap from real grid values
            const polyBounds = farmBorderLayer.getBounds();
            buildCanvasHeatmap(gridData.grid_matrix, gridData.grid_n, polyBounds, activeLayer);

            // Update all dashboard metrics with real data
            updateDashboard(gridData, weatherData);

        } catch (e) {
            console.error('Analysis error:', e);
        } finally {
            scanBtn.innerHTML = '🛰️ Refresh Satellite Scene';
        }
    }

    // ─── 11. Dashboard update with real data ──────────────────────────────────
    function updateDashboard(gridData, weatherData) {
        const ind = gridData.center_indices;
        const bands = gridData.center_bands_raw;
        const zonal = gridData.zonal_distribution;
        const metrics = gridData.metrics;

        // Header
        $('crop-type-badge').innerText = `Crop: ${currentFarm.crop}`;
        const areaM2 = currentPolygonCoords ? Math.round(polygonAreaM2(currentPolygonCoords)) : currentFarm.areaM2;
        const areaAcres = currentPolygonCoords ? (areaM2 / 4046.86).toFixed(1) : currentFarm.areaAcres;
        $('field-area-pill').innerText = `${areaAcres} Acres (~${Number(areaM2).toLocaleString()} m²)`;

        // NDVI
        const ndvi = ind.NDVI;
        $('metric-ndvi-val').innerText = ndvi.toFixed(3);
        $('ndvi-bar-fill').style.width = `${Math.min(100, Math.max(0, ndvi * 100))}%`;
        const ndviBadge = $('ndvi-status-badge');
        if (ndvi >= 0.65) { ndviBadge.innerText = 'Vigorous';  ndviBadge.className = 'm-status status-healthy'; }
        else if (ndvi >= 0.40) { ndviBadge.innerText = 'Moderate'; ndviBadge.className = 'm-status status-optimal'; }
        else { ndviBadge.innerText = 'Stressed';  ndviBadge.className = 'm-status status-warning'; }

        // NDWI
        const ndwi = ind.NDWI;
        $('metric-ndwi-val').innerText = ndwi.toFixed(3);
        $('ndwi-bar-fill').style.width = `${Math.min(100, Math.max(0, ndwi * 100))}%`;
        const ndwiBadge = $('ndwi-status-badge');
        if (ndwi >= 0.35) { ndwiBadge.innerText = 'Adequate';     ndwiBadge.className = 'm-status status-optimal'; }
        else { ndwiBadge.innerText = 'Water Deficit'; ndwiBadge.className = 'm-status status-warning'; }

        // NDRE & SAVI
        $('metric-ndre-val').innerText = ind.NDRE.toFixed(3);
        $('ndre-bar-fill').style.width = `${Math.min(100, Math.max(0, ind.NDRE * 100))}%`;
        $('metric-savi-val').innerText = ind.SAVI.toFixed(3);
        $('savi-bar-fill').style.width = `${Math.min(100, Math.max(0, ind.SAVI * 100))}%`;

        // Raw Bands
        if (bands) {
            $('b-b2').innerText = bands.B02.toFixed(4);
            $('b-b3').innerText = bands.B03.toFixed(4);
            $('b-b4').innerText = bands.B04.toFixed(4);
            $('b-b5').innerText = bands.B05.toFixed(4);
            $('b-b8').innerText = bands.B08.toFixed(4);
            $('b-b11').innerText = bands.B11.toFixed(4);
        }

        // Zonal distribution
        $('z-healthy-pct').innerText = `${zonal.healthy_pct}%`;
        $('z-healthy-fill').style.width = `${zonal.healthy_pct}%`;
        $('z-moderate-pct').innerText = `${zonal.moderate_pct}%`;
        $('z-moderate-fill').style.width = `${zonal.moderate_pct}%`;
        $('z-stressed-pct').innerText = `${zonal.stressed_pct}%`;
        $('z-stressed-fill').style.width = `${zonal.stressed_pct}%`;

        // Telemetry
        if (gridData.scene) {
            $('telem-scene-id').innerText = gridData.scene.scene_id.slice(0, 22) + '…';
            $('telem-scene-id').title = gridData.scene.scene_id;
            $('telem-date').innerText = gridData.scene.datetime.slice(0, 10);
            $('telem-cloud').innerText = `${gridData.scene.cloud_cover}%`;
            $('status-text-val').innerText = `${gridData.scene.platform} Live`;
        }

        // Chart — show grid cell NDVI and NDWI values as a spatial distribution series
        const allNdvi = gridData.grid_matrix.flat().filter(c => c).map(c => c.indices.NDVI);
        const allNdwi = gridData.grid_matrix.flat().filter(c => c).map(c => c.indices.NDWI);
        const labels = allNdvi.map((_, i) => `Cell ${i + 1}`);
        phenologyChart.data.labels = labels;
        phenologyChart.data.datasets[0].data = allNdvi;
        phenologyChart.data.datasets[1].data = allNdwi;
        phenologyChart.data.datasets[0].label = `Real NDVI (avg=${metrics.avg_ndvi})`;
        phenologyChart.data.datasets[1].label = `Real NDWI (avg=${gridData.metrics.avg_ndwi ?? ndwi.toFixed(3)})`;
        phenologyChart.update();
        $('chart-sub-label').innerText = `${allNdvi.length} real 10m satellite cells`;

        // Weather
        if (weatherData && weatherData.current) {
            const w = weatherData.current;
            $('weather-temp').innerText = `${w.temperature_2m}°C`;
            $('weather-hum').innerText = `${w.relative_humidity_2m}%`;
            $('weather-soil-moist').innerText = `${w.soil_moisture_0_to_10cm} m³/m³`;
            $('weather-rain').innerText = `${w.precipitation} mm`;
        }

        // Advisories
        const advEl = $('advisory-list');
        advEl.innerHTML = '';
        (gridData.recommendations || []).forEach(rec => {
            const cls = rec.type === 'success' ? 'adv-success' : rec.type === 'warning' ? 'adv-warning' : 'adv-info';
            advEl.innerHTML += `
                <div class="advisory-item ${cls}">
                    <span class="adv-icon">${rec.icon}</span>
                    <div>
                        <div class="adv-title">${rec.title}</div>
                        <div class="adv-desc">${rec.detail}</div>
                    </div>
                </div>`;
        });
    }

    // ─── 12. Legend ───────────────────────────────────────────────────────────
    function updateLegendUI() {
        const configs = {
            ndvi: { title: 'Real NDVI', grad: 'linear-gradient(90deg,#d73027 0%,#fee08b 40%,#66bd63 70%,#1a9850 100%)', low: '-0.1 (Bare/Water)', mid: '0.40 (Moderate)', high: '0.90 (Vigorous)' },
            ndwi: { title: 'Real NDWI (Moisture)', grad: 'linear-gradient(90deg,#ff6400 0%,#ffd200 40%,#00b0ff 100%)', low: '-0.2 (Dry)', mid: '0.30 (Moderate)', high: '0.80 (Moist)' },
            ndre: { title: 'Real NDRE (Chlorophyll)', grad: 'linear-gradient(90deg,#440154 0%,#21918c 50%,#fde725 100%)', low: '0.0 (Low N)', mid: '0.35 (Normal)', high: '0.80 (High N)' },
            savi: { title: 'Real SAVI', grad: 'linear-gradient(90deg,#d73027 0%,#fee08b 50%,#1a9850 100%)', low: '0.0 (Soil)', mid: '0.40 (Emerging)', high: '0.80 (Dense)' },
            nir:  { title: 'False Color NIR', grad: 'linear-gradient(90deg,#111 0%,#880022 50%,#ff0044 100%)', low: 'Non-veg', mid: 'Crops', high: 'Vigorous' },
            rgb:  { title: 'True Color RGB', grad: 'linear-gradient(90deg,#332211 0%,#556633 50%,#226622 100%)', low: 'True Optical', mid: 'BOA L2A', high: '10m GSD' },
        };
        const c = configs[activeLayer] || configs.ndvi;
        $('legend-title').innerText = c.title;
        $('legend-gradient-bar').style.background = c.grad;
        $('tick-low').innerText = c.low;
        $('tick-mid').innerText = c.mid;
        $('tick-high').innerText = c.high;
    }

    // ─── 13. Full field refresh ───────────────────────────────────────────────
    function refreshField() {
        const coords = getActivePolygon();
        const centroid = polygonCentroid(coords);
        currentFarm.lat = centroid.lat;
        currentFarm.lng = centroid.lng;
        renderBorder(coords);
        loadSatTileLayer();
        analyzeField();
    }

    // ─── 14. Opacity slider ───────────────────────────────────────────────────
    opacitySlider.addEventListener('input', e => {
        currentOpacity = parseFloat(e.target.value) / 100;
        opacityValText.innerText = `${e.target.value}%`;
        if (canvasHeatmapLayer) canvasHeatmapLayer.setOpacity(currentOpacity);
    });

    // ─── 15. Layer buttons ────────────────────────────────────────────────────
    layerBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            layerBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            activeLayer = btn.dataset.layer;
            updateLegendUI();
            // Rebuild canvas heatmap with same grid data using new layer colors
            analyzeField();
        });
    });

    // ─── 16. Region preset selector ──────────────────────────────────────────
    regionSelect.addEventListener('change', e => {
        const preset = regionPresets[e.target.value];
        if (!preset) return;
        currentPolygonCoords = null;
        currentFarm = { ...preset };
        map.setView([currentFarm.lat, currentFarm.lng], 15);
        refreshField();
    });

    // ─── 17. Scan / Reset buttons ─────────────────────────────────────────────
    scanBtn.addEventListener('click', refreshField);
    resetBtn.addEventListener('click', () => {
        const c = polygonCentroid(getActivePolygon());
        map.setView([c.lat, c.lng], 15);
    });

    // ─── 18. Custom polygon drawing ──────────────────────────────────────────
    drawBtn.addEventListener('click', () => {
        isDrawingMode ? cancelDrawing() : startDrawing();
    });

    function startDrawing() {
        isDrawingMode = true;
        drawPoints = [];
        drawBtn.innerText = '❌ Cancel Drawing';
        drawToast.style.display = 'flex';
        map.getContainer().style.cursor = 'crosshair';
        if (farmBorderLayer) map.removeLayer(farmBorderLayer);
        if (canvasHeatmapLayer) map.removeLayer(canvasHeatmapLayer);
    }

    function cancelDrawing() {
        isDrawingMode = false;
        drawBtn.innerHTML = '✏️ Draw Custom Field';
        drawToast.style.display = 'none';
        map.getContainer().style.cursor = '';
        clearDrawArtifacts();
        refreshField();
    }

    function clearDrawArtifacts() {
        drawMarkers.forEach(m => map.removeLayer(m));
        drawMarkers = [];
        if (drawPolyline) map.removeLayer(drawPolyline);
        drawPolyline = null;
    }

    map.on('click', e => {
        if (!isDrawingMode) return;
        const pt = [e.latlng.lat, e.latlng.lng];
        drawPoints.push(pt);
        const marker = L.circleMarker(pt, { radius: 5, color: '#00b0ff', fillColor: '#fff', fillOpacity: 1 }).addTo(map);
        drawMarkers.push(marker);
        if (drawPoints.length > 1) {
            if (drawPolyline) map.removeLayer(drawPolyline);
            drawPolyline = L.polyline(drawPoints, { color: '#00b0ff', weight: 2, dashArray: '5,5' }).addTo(map);
        }
    });

    finishDrawBtn.addEventListener('click', () => {
        if (drawPoints.length < 3) { alert('Click at least 3 points to define a polygon.'); return; }
        currentPolygonCoords = [...drawPoints];
        clearDrawArtifacts();
        isDrawingMode = false;
        drawBtn.innerHTML = '✏️ Redraw Custom Field';
        drawToast.style.display = 'none';
        map.getContainer().style.cursor = '';

        // Update currentFarm with centroid of drawn polygon
        const centroid = polygonCentroid(currentPolygonCoords);
        currentFarm = {
            ...currentFarm,
            lat: centroid.lat,
            lng: centroid.lng,
            name: 'Custom Farm Boundary',
            crop: currentFarm.crop || 'Custom Crop',
        };
        refreshField();
    });

    cancelDrawBtn.addEventListener('click', cancelDrawing);

    // ─── 19. Geocoding search ─────────────────────────────────────────────────
    async function geocodeSearch() {
        const q = searchInput.value.trim();
        if (!q) return;
        searchBtn.innerText = 'Searching…';
        try {
            const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q)}`);
            const data = await r.json();
            if (data && data.length > 0) {
                const lat = parseFloat(data[0].lat), lng = parseFloat(data[0].lon);
                currentPolygonCoords = null;
                currentFarm = {
                    name: data[0].display_name.split(',')[0],
                    lat, lng, crop: 'Regional Crop', areaAcres: 10.0, areaM2: 40470
                };
                map.setView([lat, lng], 15);
                refreshField();
            } else {
                alert(`Location "${q}" not found.`);
            }
        } catch (e) { console.error('Geocode error:', e); }
        finally { searchBtn.innerText = 'Search'; }
    }

    searchBtn.addEventListener('click', geocodeSearch);
    searchInput.addEventListener('keypress', e => { if (e.key === 'Enter') geocodeSearch(); });

    // ─── 20. Print ────────────────────────────────────────────────────────────
    $('print-report-btn').addEventListener('click', () => window.print());

    // ─── 21. Boot ─────────────────────────────────────────────────────────────
    refreshField();
});
