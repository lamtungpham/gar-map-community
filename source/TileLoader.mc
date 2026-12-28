import Toybox.Communications;
import Toybox.Graphics;
import Toybox.Lang;
import Toybox.Math;
import Toybox.System;
import Toybox.WatchUi;

//! Quan ly toi da 1 anh nen ban do raster 256x256 (Huong A) cho FR255 64 mau MIP.
//! - Chi tai khi bat che do "Tu dong" (basemapMode == 0), co Bluetooth, du RAM trong (>115 KB),
//!   va khong trung voi luong sync/reroute chinh.
//! - Tu dong roi ve ban do Vector sach (Huong B) khi mat mang, loi anh, het thoi gian, hoac thieu RAM.
class TileLoader {
    public static const MODE_AUTO = 0;   // Anh raster + tu dong fallback Vector
    public static const MODE_VECTOR = 1; // Chi Vector offline

    private static const MIN_FREE_MEM_FETCH = 117760; // 115 KB
    private static const SAFE_KEEP_OLD_MEM = 179200;  // 175 KB
    private static const FETCH_COOLDOWN_MS = 4500;
    private static const BACKOFF_1_MS = 10000;
    private static const BACKOFF_2_MS = 25000;
    private static const BACKOFF_3_MS = 60000;

    public var basemapMode as Number = MODE_VECTOR;
    public var bitmap as WatchUi.BitmapResource or Graphics.BitmapReference or Null = null;
    public var tileZ as Number = -1;
    public var tileQx as Number = -1;
    public var tileQy as Number = -1;
    public var tileDark as Boolean = false;
    public var tileCx as Float = 0.0f;
    public var tileCy as Float = 0.0f;
    public var tileMPerPx as Float = 0.0f;
    public var tileW as Number = 256;
    public var tileH as Number = 256;

    public var isLoading as Boolean = false;
    public var lastErrorCode as Number = 0;
    private var _errStreak as Number = 0;
    private var _nextAllowedMs as Number = 0;
    private var _reqGen as Number = 0;
    private var _inflightGen as Number = 0;
    private var _inflightZ as Number = -1;
    private var _inflightQx as Number = -1;
    private var _inflightQy as Number = -1;
    private var _inflightDark as Boolean = false;
    private var _inflightCx as Float = 0.0f;
    private var _inflightCy as Float = 0.0f;
    private var _inflightMPerPx as Float = 0.0f;

    public function initialize() {
        basemapMode = RouteStorage.getBasemapMode();
    }

    public function setBasemapMode(mode as Number) as Void {
        var clean = (mode == MODE_VECTOR) ? MODE_VECTOR : MODE_AUTO;
        if (clean != basemapMode) {
            basemapMode = clean;
            RouteStorage.setBasemapMode(clean);
            reset();
        }
    }

    public static function targetZ(zoomM as Number) as Number {
        if (zoomM <= 100) { return 17; }
        if (zoomM <= 250) { return 16; }
        return 15;
    }

    public static function refreshDistM(z as Number) as Float {
        if (z >= 17) { return 35.0f; }
        if (z == 16) { return 45.0f; }
        return 140.0f;
    }

    public static function validRangeM(z as Number) as Float {
        if (z >= 17) { return 130.0f; }
        if (z == 16) { return 270.0f; }
        return 530.0f;
    }

    public function isUsableFor(px as Float, py as Float, zoomM as Number, dark as Boolean) as Boolean {
        if (basemapMode != MODE_AUTO || bitmap == null || tileDark != dark || tileMPerPx <= 0.0f) {
            return false;
        }
        var z = targetZ(zoomM);
        if (tileZ != z) {
            return false;
        }
        var range = validRangeM(z);
        var dx = px - tileCx;
        var dy = py - tileCy;
        return (dx * dx + dy * dy) <= (range * range);
    }

    public function needsEdgeVectorFallback(px as Float, py as Float, zoomM as Number) as Boolean {
        if (bitmap == null) { return true; }
        var z = targetZ(zoomM);
        var edge = validRangeM(z) * 0.65f;
        var dx = px - tileCx;
        var dy = py - tileCy;
        return (dx * dx + dy * dy) > (edge * edge);
    }

    public function maybeRequest(
        baseUrl as String,
        route as RouteData,
        px as Float,
        py as Float,
        zoomM as Number,
        dark as Boolean,
        busySync as Boolean
    ) as Void {
        if (basemapMode != MODE_AUTO || busySync || isLoading || !route.hasRoute) {
            return;
        }
        var ds = System.getDeviceSettings();
        if ((ds has :phoneConnected) && !ds.phoneConnected) {
            return;
        }
        var now = System.getTimer();
        if (now < _nextAllowedMs) {
            return;
        }
        var stats = System.getSystemStats();
        if (stats.freeMemory < MIN_FREE_MEM_FETCH) {
            if (bitmap != null) {
                bitmap = null;
                tileZ = -1;
            }
            return;
        }

        var z = targetZ(zoomM);
        if (bitmap != null && tileZ == z && tileDark == dark) {
            var rDist = refreshDistM(z);
            var cdx = px - tileCx;
            var cdy = py - tileCy;
            if ((cdx * cdx + cdy * cdy) < (rDist * rDist)) {
                return;
            }
        }

        var ll = route.metersToLatLon(px, py);
        var latDeg = ll[0];
        var lonDeg = ll[1];
        if (latDeg < -80.0d || latDeg > 80.0d) {
            return;
        }
        var n = (1 << z).toDouble();
        var fx = ((lonDeg + 180.0d) / 360.0d) * n;
        var latRad = latDeg * Math.PI / 180.0d;
        var fy = ((1.0d - Math.ln(Math.tan(latRad) + 1.0d / Math.cos(latRad)).toDouble() / Math.PI) / 2.0d) * n;
        var qx = Math.round(fx * 4.0d).toNumber();
        var qy = Math.round(fy * 4.0d).toNumber();

        if (bitmap != null && tileZ == z && tileDark == dark && tileQx == qx && tileQy == qy) {
            return;
        }

        var cleanUrl = _trimTrailingSlash(baseUrl);
        if (cleanUrl.length() < 7) {
            return;
        }

        // Tinh nguoc tam cua quarter-tile (qx/4, qy/4) de khop tuyet doi voi phep chieu vector
        var tLon = ((qx.toDouble() / 4.0d) / n) * 360.0d - 180.0d;
        var mercN = Math.PI * (1.0d - 2.0d * (qy.toDouble() / 4.0d) / n);
        var eMerc = Math.pow(Math.E, mercN).toDouble();
        var sinhM = (eMerc - 1.0d / eMerc) * 0.5d;
        var tLat = Math.atan(sinhM).toDouble() * 180.0d / Math.PI;
        var centerM = route.latLonToMeters(tLat, tLon);
        var mPerPx = (156543.03392d * Math.cos(tLat * Math.PI / 180.0d) / n).toFloat();

        if (stats.freeMemory < SAFE_KEEP_OLD_MEM && bitmap != null) {
            bitmap = null;
            tileZ = -1;
        }

        _reqGen++;
        _inflightGen = _reqGen;
        _inflightZ = z;
        _inflightQx = qx;
        _inflightQy = qy;
        _inflightDark = dark;
        _inflightCx = centerM[0];
        _inflightCy = centerM[1];
        _inflightMPerPx = mPerPx;
        isLoading = true;
        _nextAllowedMs = now + FETCH_COOLDOWN_MS;

        var params = {
            "z" => z.toString(),
            "qx" => qx.toString(),
            "qy" => qy.toString(),
            "theme" => (dark ? "dark" : "light")
        } as Dictionary<Object, Object>;
        if (route.tileToken.length() > 0) {
            params["t"] = route.tileToken;
        } else if (route.routeCode.length() >= 3) {
            params["code"] = route.routeCode;
        }

        var opts = {
            :maxWidth => 256,
            :maxHeight => 256,
            :dithering => Communications.IMAGE_DITHERING_NONE
        };
        System.println("[GarMap] TILE req z=" + z + " theme=" + (dark ? "dark" : "light"));
        try {
            Communications.makeImageRequest(cleanUrl + "/api/map/tile", params as Dictionary, opts, method(:onTileResp));
        } catch (ex) {
            isLoading = false;
            lastErrorCode = -1;
            _bumpBackoff(now);
            System.println("[GarMap] TILE req EX: " + ex.getErrorMessage());
        }
    }

    public function onTileResp(
        responseCode as Number,
        data as WatchUi.BitmapResource or Graphics.BitmapReference or Null
    ) as Void {
        isLoading = false;
        if (_inflightGen != _reqGen || basemapMode != MODE_AUTO) {
            return;
        }
        var now = System.getTimer();
        if (responseCode == 200 && data != null) {
            bitmap = data;
            tileZ = _inflightZ;
            tileQx = _inflightQx;
            tileQy = _inflightQy;
            tileDark = _inflightDark;
            tileCx = _inflightCx;
            tileCy = _inflightCy;
            tileMPerPx = _inflightMPerPx;
            tileW = data.getWidth();
            tileH = data.getHeight();
            lastErrorCode = 0;
            _errStreak = 0;
            _nextAllowedMs = now + FETCH_COOLDOWN_MS;
            System.println("[GarMap] TILE OK z=" + tileZ + " " + tileW + "x" + tileH);
            WatchUi.requestUpdate();
            return;
        }

        lastErrorCode = responseCode;
        _bumpBackoff(now);
        System.println("[GarMap] TILE ERR code=" + responseCode + " streak=" + _errStreak);
    }

    public function reset() as Void {
        _reqGen++;
        isLoading = false;
        bitmap = null;
        tileZ = -1;
        tileQx = -1;
        tileQy = -1;
        tileMPerPx = 0.0f;
        lastErrorCode = 0;
        _errStreak = 0;
        _nextAllowedMs = 0;
    }

    private function _bumpBackoff(now as Number) as Void {
        _errStreak++;
        var waitMs = BACKOFF_1_MS;
        if (_errStreak == 2) { waitMs = BACKOFF_2_MS; }
        else if (_errStreak >= 3) { waitMs = BACKOFF_3_MS; }
        _nextAllowedMs = now + waitMs;
    }

    private function _trimTrailingSlash(s as String) as String {
        var len = s.length();
        while (len > 0) {
            var last = s.substring(len - 1, len);
            if (last != null && last.equals("/")) {
                len--;
            } else {
                break;
            }
        }
        var out = s.substring(0, len);
        return (out != null) ? out : s;
    }
}
