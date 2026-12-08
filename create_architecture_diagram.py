import matplotlib.pyplot as plt
import matplotlib.patches as patches

def draw_system_architecture():
    fig, ax = plt.subplots(figsize=(10, 6.5), dpi=300)
    ax.set_xlim(0, 10)
    ax.set_ylim(0, 7)
    ax.axis('off')

    # Color Palette
    primary_green = "#2e7d32"
    light_green = "#e8f5e9"
    primary_blue = "#1565c0"
    light_blue = "#e3f2fd"
    primary_orange = "#e65100"
    light_orange = "#fff3e0"
    primary_purple = "#6a1b9a"
    light_purple = "#f3e5f5"
    gray_bg = "#f5f5f5"

    # Title Banner
    ax.text(5, 6.6, "CropShield: Multi-Spectral Satellite Processing Engine Architecture",
            fontsize=13, fontweight='bold', ha='center', va='center', color="#1b5e20")

    # Layer 1: Client Presentation Layer
    rect1 = patches.FancyBboxPatch((0.5, 4.4), 3.8, 1.8, boxstyle="round,pad=0.1,rounding_size=0.15",
                                  linewidth=1.5, edgecolor=primary_green, facecolor=light_green)
    ax.add_patch(rect1)
    ax.text(2.4, 5.9, "1. Client Presentation Layer (Browser)", fontsize=10, fontweight='bold', ha='center', color=primary_green)
    ax.text(2.4, 5.4, "• Leaflet.js Interactive Satellite Map\n• GeoJSON Farm Boundary Drawer\n• Spectral Heatmap & Layer Switcher\n• Chart.js 6-Month Trend Dashboard",
            fontsize=8, ha='center', va='center', color="#212121")

    # Layer 2: API Gateway & Controller
    rect2 = patches.FancyBboxPatch((5.7, 4.4), 3.8, 1.8, boxstyle="round,pad=0.1,rounding_size=0.15",
                                  linewidth=1.5, edgecolor=primary_blue, facecolor=light_blue)
    ax.add_patch(rect2)
    ax.text(7.6, 5.9, "2. API Gateway & Auth Subsystem", fontsize=10, fontweight='bold', ha='center', color=primary_blue)
    ax.text(7.6, 5.4, "• FastAPI Asynchronous Route Handler\n• Copernicus OAuth2 Token Manager\n• Coordinates & Date Range Validator\n• Response Compression & JSON Engine",
            fontsize=8, ha='center', va='center', color="#212121")

    # Arrow 1 -> 2
    ax.annotate("", xy=(5.6, 5.3), xytext=(4.4, 5.3),
                arrowprops=dict(arrowstyle="->", lw=2, color=primary_green))
    ax.text(5.0, 5.5, "POST /api/analyze\n(BBOX GeoJSON)", fontsize=7.5, fontweight='bold', ha='center', color="#333333")

    # Layer 3: Sentinel-2 API Subsystem
    rect3 = patches.FancyBboxPatch((5.7, 2.0), 3.8, 1.7, boxstyle="round,pad=0.1,rounding_size=0.15",
                                  linewidth=1.5, edgecolor=primary_purple, facecolor=light_purple)
    ax.add_patch(rect3)
    ax.text(7.6, 3.4, "3. ESA Copernicus Satellite API", fontsize=10, fontweight='bold', ha='center', color=primary_purple)
    ax.text(7.6, 2.8, "• Sentinel-2 L2A Multi-Spectral Fetcher\n• Band 4 (Red) & Band 8 (NIR) Extraction\n• Band 3 (Green) & SWIR Ingestion\n• SCL Cloud & Shadow Mask Filtering",
            fontsize=8, ha='center', va='center', color="#212121")

    # Arrow 2 -> 3
    ax.annotate("", xy=(7.6, 3.8), xytext=(7.6, 4.3),
                arrowprops=dict(arrowstyle="->", lw=2, color=primary_blue))
    ax.text(8.2, 4.05, "OAuth2 Query", fontsize=7.5, ha='left', color="#333333")

    # Layer 4: NumPy Spectral Processing Engine
    rect4 = patches.FancyBboxPatch((0.5, 2.0), 3.8, 1.7, boxstyle="round,pad=0.1,rounding_size=0.15",
                                  linewidth=1.5, edgecolor=primary_orange, facecolor=light_orange)
    ax.add_patch(rect4)
    ax.text(2.4, 3.4, "4. NumPy Spectral Processing Engine", fontsize=10, fontweight='bold', ha='center', color=primary_orange)
    ax.text(2.4, 2.8, "• NDVI = (NIR - Red) / (NIR + Red)\n• NDWI = (Green - NIR) / (Green + NIR)\n• Pixel Matrix Filtering & Masking\n• Statistical Mean & Anomaly Detection",
            fontsize=8, ha='center', va='center', color="#212121")

    # Arrow 3 -> 4
    ax.annotate("", xy=(4.4, 2.85), xytext=(5.6, 2.85),
                arrowprops=dict(arrowstyle="->", lw=2, color=primary_purple))
    ax.text(5.0, 3.05, "Raw Spectral\nBand Arrays", fontsize=7.5, fontweight='bold', ha='center', color="#333333")

    # Arrow 4 -> 1
    ax.annotate("", xy=(2.4, 4.3), xytext=(2.4, 3.8),
                arrowprops=dict(arrowstyle="->", lw=2, color=primary_orange))
    ax.text(1.7, 4.05, "Heatmap Tile &\nJSON Metrics", fontsize=7.5, fontweight='bold', ha='right', color="#333333")

    # Layer 5: Fallback Security Net
    rect5 = patches.FancyBboxPatch((3.0, 0.3), 4.0, 1.1, boxstyle="round,pad=0.1,rounding_size=0.15",
                                  linewidth=1.5, linestyle="--", edgecolor="#d32f2f", facecolor="#ffebee")
    ax.add_patch(rect5)
    ax.text(5.0, 1.1, "5. Fail-Safe Offline Matrix Engine", fontsize=9.5, fontweight='bold', ha='center', color="#d32f2f")
    ax.text(5.0, 0.65, "Deterministic Fallback Matrix Generator\n(Guarantees 100% Uptime for Lab Demonstrations)",
            fontsize=7.5, ha='center', va='center', color="#b71c1c")

    # Dashed Arrow 5 -> 4
    ax.annotate("", xy=(2.4, 1.9), xytext=(3.2, 1.3),
                arrowprops=dict(arrowstyle="->", lw=1.5, linestyle="--", color="#d32f2f"))

    plt.tight_layout()
    img_path = r"C:\Users\harshal\.gemini\antigravity\scratch\cropshield_app\architecture_diagram.png"
    plt.savefig(img_path, dpi=300, bbox_inches='tight')
    plt.close()
    print(f"Architecture diagram saved at {img_path}")

if __name__ == "__main__":
    draw_system_architecture()
