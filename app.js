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
    let gridHeatmapLayerGroup = null; // Interactive grid-based health visualization
    let realSatTileLayer = null;      // Full scene tile layer for RGB/NIR & reference
    let activeAnalysisId = 0;         // Prevents stale responses from overwriting newer field
    let activeAbortController = null;
    let lastGridData = null;
    let lastWeatherData = null;
    let lastAnalysisTime = null;

    const DEFAULT_HEALTH_THRESHOLDS = {
        healthy_min_ndvi: 0.60,
        moderate_min_ndvi: 0.35,
    };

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
    const downloadPdfBtn = $('download-pdf-btn');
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

    // ─── 8. Interactive grid-based health heatmap from REAL data ─────────────
    function classifyHealth(ndvi, thresholds = DEFAULT_HEALTH_THRESHOLDS) {
        if (ndvi === null || ndvi === undefined || !Number.isFinite(ndvi)) return null;
        if (ndvi >= thresholds.healthy_min_ndvi) return 'healthy';
        if (ndvi >= thresholds.moderate_min_ndvi) return 'moderate';
        return 'stressed';
    }

    function healthColor(healthClass) {
        if (healthClass === 'healthy') return '#00e676';
        if (healthClass === 'moderate') return '#ffca28';
        if (healthClass === 'stressed') return '#ff5252';
        return null;
    }

    function valueToLayerColor(cell, layer, thresholds) {
        if (!cell || !cell.indices) return null;
        if (layer === 'ndvi') {
            const hc = cell.health_class || classifyHealth(cell.indices.NDVI, thresholds);
            return healthColor(hc);
        }
        const val = layer === 'ndwi' ? cell.indices.NDWI
            : layer === 'ndre' ? cell.indices.NDRE
            : layer === 'savi' ? cell.indices.SAVI
            : cell.indices.NDVI;
        if (val === null || val === undefined || !Number.isFinite(val)) return null;
        if (layer === 'ndwi') {
            if (val < 0.20) return '#ff6400';
            if (val < 0.40) return '#ffd200';
            return '#00b0ff';
        }
        if (layer === 'ndre') {
            if (val < 0.20) return '#440154';
            if (val < 0.45) return '#21918c';
            return '#fde725';
        }
        // savi
        if (val < 0.30) return '#ff5252';
        if (val < 0.55) return '#ffca28';
        return '#00e676';
    }

    function clearHeatmap() {
        if (gridHeatmapLayerGroup) {
            map.removeLayer(gridHeatmapLayerGroup);
            gridHeatmapLayerGroup = null;
        }
        const hud = $('pixel-probe-hud');
        if (hud) hud.style.display = 'none';
    }

    function updatePixelProbe(cell, thresholds) {
        const hud = $('pixel-probe-hud');
        if (!hud || !cell || !cell.indices || !cell.bands) return;
        hud.style.display = 'block';
        $('probe-coord').innerText = `${cell.lat.toFixed(4)}, ${cell.lng.toFixed(4)}`;
        $('probe-ndvi').innerText = cell.indices.NDVI.toFixed(3);
        $('probe-ndwi').innerText = cell.indices.NDWI.toFixed(3);
        $('probe-b4').innerText = cell.bands.B04.toFixed(4);
        $('probe-b8').innerText = cell.bands.B08.toFixed(4);
        $('probe-b11').innerText = cell.bands.B11.toFixed(4);

        const hc = cell.health_class || classifyHealth(cell.indices.NDVI, thresholds);
        const statusEl = $('probe-status');
        if (hc === 'healthy') {
            statusEl.innerText = 'Healthy';
            statusEl.className = 'badge badge-success';
        } else if (hc === 'moderate') {
            statusEl.innerText = 'Moderate';
            statusEl.className = 'badge badge-warning';
        } else {
            statusEl.innerText = 'Stressed';
            statusEl.className = 'badge badge-danger';
        }
    }

    function renderGridHeatmap(gridData, layer) {
        clearHeatmap();

        // Optical/NIR layers use the real Sentinel-2 tile layer directly
        if (layer === 'rgb' || layer === 'nir') {
            if (realSatTileLayer) realSatTileLayer.setOpacity(currentOpacity);
            if (farmBorderLayer) farmBorderLayer.bringToFront();
            return;
        }
        if (realSatTileLayer) realSatTileLayer.setOpacity(0.0);

        if (!gridData || !gridData.grid_matrix || !gridData.bbox) return;
        const gridN = gridData.grid_n || gridData.grid_matrix.length;
        const bbox = gridData.bbox;
        const thresholds = (gridData.zonal_distribution && gridData.zonal_distribution.thresholds) || DEFAULT_HEALTH_THRESHOLDS;

        const latSpan = Math.max(0.0002, bbox.max_lat - bbox.min_lat);
        const lngSpan = Math.max(0.0002, bbox.max_lng - bbox.min_lng);
        const stepLat = gridN > 1 ? (latSpan * 0.8) / (gridN - 1) : latSpan * 0.8;
        const stepLng = gridN > 1 ? (lngSpan * 0.8) / (gridN - 1) : lngSpan * 0.8;
        const halfLat = stepLat / 2;
        const halfLng = stepLng / 2;

        gridHeatmapLayerGroup = L.layerGroup();

        for (let r = 0; r < gridN; r++) {
            for (let c = 0; c < gridN; c++) {
                const cell = gridData.grid_matrix[r] && gridData.grid_matrix[r][c];
                // Do not render outside-polygon or invalid/nodata cells
                if (!cell || !cell.indices || !Number.isFinite(cell.indices.NDVI)) continue;

                const fillColor = valueToLayerColor(cell, layer, thresholds);
                if (!fillColor) continue;

                const cellBounds = [
                    [cell.lat - halfLat, cell.lng - halfLng],
                    [cell.lat + halfLat, cell.lng + halfLng]
                ];

                const rect = L.rectangle(cellBounds, {
                    color: 'rgba(255, 255, 255, 0.28)',
                    weight: 1,
                    fillColor,
                    fillOpacity: currentOpacity,
                });

                rect.on('mouseover click', () => {
                    rect.setStyle({ weight: 2, color: '#ffffff' });
                    updatePixelProbe(cell, thresholds);
                });
                rect.on('mouseout', () => {
                    rect.setStyle({ weight: 1, color: 'rgba(255, 255, 255, 0.28)' });
                });

                gridHeatmapLayerGroup.addLayer(rect);
            }
        }

        gridHeatmapLayerGroup.addTo(map);
        if (farmBorderLayer) farmBorderLayer.bringToFront();
    }

    // ─── 8b. Loading, clear-old, and error state helpers ──────────────────────
    function clearDashboardMetrics() {
        ['metric-ndvi-val', 'metric-ndwi-val', 'metric-ndre-val', 'metric-savi-val',
         'b-b2', 'b-b3', 'b-b4', 'b-b5', 'b-b8', 'b-b11',
         'z-avg-ndvi', 'z-valid-cells', 'z-excluded-cells'].forEach(id => {
            const el = $(id);
            if (el) el.innerText = '--';
        });
        ['ndvi-bar-fill', 'ndwi-bar-fill', 'ndre-bar-fill', 'savi-bar-fill',
         'z-healthy-fill', 'z-moderate-fill', 'z-stressed-fill'].forEach(id => {
            const el = $(id);
            if (el) el.style.width = '0%';
        });
        ['z-healthy-pct', 'z-moderate-pct', 'z-stressed-pct'].forEach(id => {
            const el = $(id);
            if (el) el.innerText = '--';
        });
        $('telem-scene-id').innerText = 'Loading STAC...';
        $('telem-date').innerText = '-';
        $('telem-cloud').innerText = '-';
        $('advisory-list').innerHTML = '';
        phenologyChart.data.labels = [];
        phenologyChart.data.datasets[0].data = [];
        phenologyChart.data.datasets[1].data = [];
        phenologyChart.update();
    }

    function setLoadingState(message) {
        lastGridData = null;
        lastWeatherData = null;
        lastAnalysisTime = null;
        if (downloadPdfBtn) downloadPdfBtn.disabled = true;
        clearHeatmap();
        clearDashboardMetrics();

        const overlay = $('map-status-overlay');
        const card = $('map-status-card');
        const spinner = $('map-status-spinner');
        const text = $('map-status-text');
        if (overlay && card && spinner && text) {
            overlay.style.display = 'flex';
            card.classList.remove('error');
            spinner.style.display = 'inline-block';
            text.innerText = message;
        }
        const alertBox = $('analysis-alert');
        if (alertBox) {
            alertBox.style.display = 'block';
            alertBox.className = 'analysis-alert loading';
            alertBox.innerText = `🛰️ ${message}`;
        }
        $('status-text-val').innerText = 'Analyzing...';
    }

    function setErrorState(message) {
        lastGridData = null;
        lastWeatherData = null;
        lastAnalysisTime = null;
        if (downloadPdfBtn) downloadPdfBtn.disabled = true;
        clearHeatmap();
        clearDashboardMetrics();

        const overlay = $('map-status-overlay');
        const card = $('map-status-card');
        const spinner = $('map-status-spinner');
        const text = $('map-status-text');
        if (overlay && card && spinner && text) {
            overlay.style.display = 'flex';
            card.classList.add('error');
            spinner.style.display = 'none';
            text.innerText = `⚠️ ${message}`;
        }
        const alertBox = $('analysis-alert');
        if (alertBox) {
            alertBox.style.display = 'block';
            alertBox.className = 'analysis-alert error';
            alertBox.innerText = `⚠️ ${message}`;
        }
        $('status-text-val').innerText = 'No Valid Imagery';
    }

    function clearStatusOverlay() {
        const overlay = $('map-status-overlay');
        if (overlay) overlay.style.display = 'none';
        const alertBox = $('analysis-alert');
        if (alertBox) alertBox.style.display = 'none';
    }

    // ─── 9. Load real satellite TILE layer (full-scene spectral reference) ────
    async function loadSatTileLayer(requestId, signal) {
        const centroid = polygonCentroid(getActivePolygon());
        const showTile = activeLayer === 'rgb' || activeLayer === 'nir';
        try {
            const r = await fetch(
                `/api/real-satellite-layer?lat=${centroid.lat}&lng=${centroid.lng}&layer=${activeLayer}`,
                { signal }
            );
            const d = await r.json();
            if (requestId !== activeAnalysisId) return;
            if (d.status === 'success' && d.tile_url) {
                if (realSatTileLayer) map.removeLayer(realSatTileLayer);
                realSatTileLayer = L.tileLayer(d.tile_url, {
                    attribution: 'Copernicus Sentinel-2 © ESA',
                    opacity: showTile ? currentOpacity : 0.0,
                    maxZoom: 18
                }).addTo(map);
                if (farmBorderLayer) farmBorderLayer.bringToFront();
                // Update telemetry
                $('telem-scene-id').innerText = d.scene_id.slice(0, 22) + '…';
                $('telem-scene-id').title = d.scene_id;
                $('telem-date').innerText = d.datetime.slice(0, 10);
                $('telem-cloud').innerText = `${d.cloud_cover}%`;
                $('status-text-val').innerText = `${d.platform} Live`;
            }
        } catch (e) {
            if (e && e.name === 'AbortError') return;
            console.warn('Tile layer load error:', e);
        }
        if (requestId === activeAnalysisId) updateLegendUI();
    }

    // ─── 10. Core field analysis: calls grid API, updates heatmap + dashboard ─
    async function analyzeField(requestId, signal) {
        const polygon = getActivePolygon();
        const centroid = polygonCentroid(polygon);
        scanBtn.innerText = '🛰️ Fetching Satellite Grid…';
        scanBtn.disabled = true;

        try {
            const [gridResp, weatherResp] = await Promise.all([
                fetch('/api/analyze-field-grid', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ polygon, grid_n: 6 }),
                    signal
                }),
                fetch(`/api/weather-advisory?lat=${centroid.lat}&lng=${centroid.lng}`, { signal })
            ]);

            const gridData = await gridResp.json().catch(() => ({
                status: 'error',
                message: `Server returned HTTP ${gridResp.status}`
            }));
            const weatherData = await weatherResp.json().catch(() => null);

            if (requestId !== activeAnalysisId) return;

            if (!gridResp.ok || gridData.status !== 'success') {
                setErrorState(gridData.message || 'No valid satellite measurements available for this field.');
                return;
            }

            lastGridData = gridData;
            lastWeatherData = weatherData;
            lastAnalysisTime = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
            if (downloadPdfBtn) downloadPdfBtn.disabled = false;
            clearStatusOverlay();
            renderGridHeatmap(gridData, activeLayer);
            updateDashboard(gridData, weatherData);

        } catch (e) {
            if (e && e.name === 'AbortError') return;
            if (requestId !== activeAnalysisId) return;
            console.error('Analysis error:', e);
            setErrorState('Unable to fetch Sentinel-2 analysis. Please check connection and retry.');
        } finally {
            if (requestId === activeAnalysisId) {
                scanBtn.innerHTML = '🛰️ Refresh Satellite Scene';
                scanBtn.disabled = false;
            }
        }
    }

    // ─── 11. Dashboard update with real data ──────────────────────────────────
    function updateDashboard(gridData, weatherData) {
        const ind = gridData.center_indices;
        const bands = gridData.center_bands_raw;
        const zonal = gridData.zonal_distribution || {};
        const metrics = gridData.metrics || {};
        const thresholds = zonal.thresholds || DEFAULT_HEALTH_THRESHOLDS;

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
        const ndviClass = classifyHealth(ndvi, thresholds);
        if (ndviClass === 'healthy') { ndviBadge.innerText = 'Healthy';  ndviBadge.className = 'm-status status-healthy'; }
        else if (ndviClass === 'moderate') { ndviBadge.innerText = 'Moderate'; ndviBadge.className = 'm-status status-warning'; }
        else { ndviBadge.innerText = 'Stressed';  ndviBadge.className = 'm-status status-danger'; }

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

        // Field Health Statistics & Zonal Distribution
        $('z-avg-ndvi').innerText = Number.isFinite(metrics.avg_ndvi) ? metrics.avg_ndvi.toFixed(3) : '--';
        $('z-valid-cells').innerText = zonal.valid_cells ?? '--';
        $('z-excluded-cells').innerText = zonal.excluded_cells ?? '--';

        const hMin = thresholds.healthy_min_ndvi.toFixed(2);
        const mMin = thresholds.moderate_min_ndvi.toFixed(2);
        const mMax = (thresholds.healthy_min_ndvi - 0.01).toFixed(2);
        $('z-healthy-label').innerText = `🟢 Healthy (NDVI ≥ ${hMin}):`;
        $('z-moderate-label').innerText = `🟡 Moderate (${mMin} - ${mMax}):`;
        $('z-stressed-label').innerText = `🔴 Stressed (NDVI < ${mMin}):`;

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
        $('chart-sub-label').innerText = `${allNdvi.length} real inside-polygon cells`;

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
        const thresholds = (lastGridData && lastGridData.zonal_distribution && lastGridData.zonal_distribution.thresholds) || DEFAULT_HEALTH_THRESHOLDS;
        const hMin = thresholds.healthy_min_ndvi.toFixed(2);
        const mMin = thresholds.moderate_min_ndvi.toFixed(2);
        const mMax = (thresholds.healthy_min_ndvi - 0.01).toFixed(2);

        const configs = {
            ndvi: {
                title: 'Field Health Classification (NDVI)',
                unit: 'Inside Polygon',
                grad: 'linear-gradient(90deg,#ff5252 0%,#ff5252 33%,#ffca28 33%,#ffca28 66%,#00e676 66%,#00e676 100%)',
                low: `🔴 Stressed (< ${mMin})`,
                mid: `🟡 Moderate (${mMin}–${mMax})`,
                high: `🟢 Healthy (≥ ${hMin})`
            },
            ndwi: { title: 'Real NDWI / NDMI (Moisture)', unit: 'B08 & B11', grad: 'linear-gradient(90deg,#ff6400 0%,#ffd200 40%,#00b0ff 100%)', low: '-0.2 (Dry)', mid: '0.30 (Moderate)', high: '0.80 (Moist)' },
            ndre: { title: 'Real NDRE (Chlorophyll)', unit: 'B08 & B05', grad: 'linear-gradient(90deg,#440154 0%,#21918c 50%,#fde725 100%)', low: '0.0 (Low N)', mid: '0.35 (Normal)', high: '0.80 (High N)' },
            savi: { title: 'Real SAVI', unit: 'Soil Adjusted', grad: 'linear-gradient(90deg,#ff5252 0%,#ffca28 50%,#00e676 100%)', low: '0.0 (Soil)', mid: '0.40 (Emerging)', high: '0.80 (Dense)' },
            nir:  { title: 'False Color NIR', unit: 'Sentinel-2', grad: 'linear-gradient(90deg,#111 0%,#880022 50%,#ff0044 100%)', low: 'Non-veg', mid: 'Crops', high: 'Vigorous' },
            rgb:  { title: 'True Color RGB', unit: 'Sentinel-2', grad: 'linear-gradient(90deg,#332211 0%,#556633 50%,#226622 100%)', low: 'True Optical', mid: 'BOA L2A', high: '10m GSD' },
        };
        const c = configs[activeLayer] || configs.ndvi;
        $('legend-title').innerText = c.title;
        if ($('legend-unit')) $('legend-unit').innerText = c.unit;
        $('legend-gradient-bar').style.background = c.grad;
        $('tick-low').innerText = c.low;
        $('tick-mid').innerText = c.mid;
        $('tick-high').innerText = c.high;
    }

    // ─── 13. Full field refresh ───────────────────────────────────────────────
    function refreshField() {
        activeAnalysisId += 1;
        const requestId = activeAnalysisId;
        if (activeAbortController) activeAbortController.abort();
        activeAbortController = new AbortController();
        const signal = activeAbortController.signal;

        const coords = getActivePolygon();
        const centroid = polygonCentroid(coords);
        currentFarm.lat = centroid.lat;
        currentFarm.lng = centroid.lng;
        renderBorder(coords);
        setLoadingState(`Analyzing Sentinel-2 imagery for ${currentFarm.name}...`);
        loadSatTileLayer(requestId, signal);
        analyzeField(requestId, signal);
    }

    // ─── 14. Opacity slider ───────────────────────────────────────────────────
    opacitySlider.addEventListener('input', e => {
        currentOpacity = parseFloat(e.target.value) / 100;
        opacityValText.innerText = `${e.target.value}%`;
        if (gridHeatmapLayerGroup) {
            gridHeatmapLayerGroup.eachLayer(layer => {
                if (typeof layer.setStyle === 'function') {
                    layer.setStyle({ fillOpacity: currentOpacity });
                }
            });
        }
        if (realSatTileLayer && (activeLayer === 'rgb' || activeLayer === 'nir')) {
            realSatTileLayer.setOpacity(currentOpacity);
        }
    });

    // ─── 15. Layer buttons ────────────────────────────────────────────────────
    layerBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            layerBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            activeLayer = btn.dataset.layer;
            updateLegendUI();
            if (activeLayer === 'rgb' || activeLayer === 'nir') {
                clearHeatmap();
                if (activeAbortController) {
                    loadSatTileLayer(activeAnalysisId, activeAbortController.signal);
                } else {
                    loadSatTileLayer(activeAnalysisId, undefined);
                }
            } else if (lastGridData) {
                renderGridHeatmap(lastGridData, activeLayer);
            } else {
                refreshField();
            }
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
        clearHeatmap();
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

    // ─── 20. Print & PDF Report Download ──────────────────────────────────────
    $('print-report-btn').addEventListener('click', () => window.print());

    if (downloadPdfBtn) {
        downloadPdfBtn.addEventListener('click', async () => {
            if (!lastGridData || lastGridData.status !== 'success') {
                setErrorState('Complete a field analysis before downloading a PDF report.');
                return;
            }
            const origText = downloadPdfBtn.innerHTML;
            downloadPdfBtn.disabled = true;
            downloadPdfBtn.innerHTML = '⏳ Generating PDF...';
            const alertBox = $('analysis-alert');

            try {
                const resp = await fetch('/api/generate-report', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        field: currentFarm,
                        polygon: getActivePolygon(),
                        analysis: lastGridData,
                        weather: lastWeatherData,
                        analyzed_at: lastAnalysisTime
                    })
                });

                if (!resp.ok) {
                    const errJson = await resp.json().catch(() => ({}));
                    throw new Error(errJson.message || `PDF generation failed (HTTP ${resp.status})`);
                }

                const blob = await resp.blob();
                const disp = resp.headers.get('Content-Disposition') || '';
                const match = disp.match(/filename="?([^"]+)"?/i);
                const filename = match ? match[1] : 'CropShield_Report.pdf';

                const url = window.URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                document.body.appendChild(a);
                a.click();
                a.remove();
                window.URL.revokeObjectURL(url);

                if (alertBox && alertBox.classList.contains('error')) {
                    alertBox.style.display = 'none';
                }
            } catch (e) {
                console.error('PDF download error:', e);
                if (alertBox) {
                    alertBox.style.display = 'block';
                    alertBox.className = 'analysis-alert error';
                    alertBox.innerText = `⚠️ ${e.message || 'Failed to download PDF report.'}`;
                }
            } finally {
                downloadPdfBtn.innerHTML = origText;
                downloadPdfBtn.disabled = !(lastGridData && lastGridData.status === 'success');
            }
        });
    }

    // ─── 21. Boot ─────────────────────────────────────────────────────────────
    refreshField();
});
