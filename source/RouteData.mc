import Toybox.Lang;
import Toybox.Math;

//! Luu tru du lieu tuyen va duong pho quanh tuyen (toa do met phang cuc bo).
//! - Ho tro tuyen THAT tai tu backend (loadReal) — khong tron lan du lieu gia.
//! - Giu loadMockDemo() rieng chi cho che do demo/kiem thu khong co tuyen that.
class RouteData {
    // Loai chi dan re
    public static const TURN_LEFT = 1;
    public static const TURN_RIGHT = 2;
    public static const TURN_STRAIGHT = 3;
    public static const TURN_ARRIVE = 4;
    public static const TURN_UTURN = 5;

    // Stride cua mang phang
    public static const ROUTE_STRIDE = 2; // [x, y]
    public static const ROAD_STRIDE = 5;  // [x0, y0, x1, y1, roadClass (1=nho, 2=vua, 3=chinh)]

    public static const MAX_TRAFFIC_ALERTS = 40;
    public static const ALERT_STRIDE = 9; // type, distance, end, x, y, km/h, bearing, confidence, source
    public static const ALERT_SPEED_LIMIT = 3;
    public var trafficAlerts as Array<Number> = [] as Array<Number>;
    public var trafficCount as Number = 0;
    public var vehicleMode as String = "motorcycle";

    public function vehicleLabel() as String {
        if (vehicleMode.equals("auto")) { return "Ô tô"; }
        return vehicleMode.equals("pedestrian") ? "Đi bộ" : "Xe máy";
    }

    public var nearby as Array = [];
    public var bgPolys as Array = [];
    public var tileToken as String = "";
    public var limitsFresh as Boolean = false;
    public var trafficMask as Number = 127;

    public var isRealRoute as Boolean = false;
    public var hasRoute as Boolean = false;
    public var routeCode as String = "";
    public var expiresAt as Number = 0;
    public var durationSec as Number = 0;

    // Tham so chieu equirectangular tu backend (khop planner/src/protocol.mjs)
    public var originLatE5 as Number = 0;
    public var originLonE5 as Number = 0;
    public var cosLatE4 as Number = 9334;
    public var destLatE5 as Number = 0;
    public var destLonE5 as Number = 0;

    // Cac diem dung trung gian (toi da 3) cho reroute giu dung thu tu
    public var wpLatE5 as Array<Number> = [] as Array<Number>;
    public var wpLonE5 as Array<Number> = [] as Array<Number>;
    public var wpX as Array<Float> = [] as Array<Float>;
    public var wpY as Array<Float> = [] as Array<Float>;
    public var wpCumDistM as Array<Number> = [] as Array<Number>;
    public var wpVisited as Array<Boolean> = [] as Array<Boolean>;
    public var wpCount as Number = 0;

    public var routePts as Array<Number> = [] as Array<Number>;
    public var routeVertexCount as Number = 0;

    public var roadSegs as Array<Number> = [] as Array<Number>;
    public var roadSegCount as Number = 0;

    public var maneuverVertex as Array<Number> = [] as Array<Number>;
    public var maneuverType as Array<Number> = [] as Array<Number>;
    public var maneuverStreet as Array<String> = [] as Array<String>;
    public var maneuverExitDeg as Array<Number> = [] as Array<Number>;
    public var maneuverCount as Number = 0;

    public var cumDist as Array<Float> = [] as Array<Float>;
    public var segLen as Array<Float> = [] as Array<Float>;
    public var totalDistM as Float = 0.0f;

    public function initialize() {
        // Khoi tao rong; GarMapApp se nap tuyen da luu, tai tu backend, hoac dung che do mo phong rieng.
    }

    public function loadReal(
        code as String,
        expSec as Number,
        latE5 as Number,
        lonE5 as Number,
        cosE4 as Number,
        durSec as Number,
        pts as Array<Number>,
        vCount as Number,
        segs as Array<Number>,
        sCount as Number,
        mVert as Array<Number>,
        mType as Array<Number>,
        mStreet as Array<String>,
        mExit as Array<Number>,
        mCount as Number
    ) as Void {
        isRealRoute = true;
        hasRoute = true;
        routeCode = code;
        expiresAt = expSec;
        originLatE5 = latE5;
        originLonE5 = lonE5;
        cosLatE4 = cosE4;
        durationSec = durSec;

        routePts = pts;
        routeVertexCount = vCount;
        roadSegs = segs;
        roadSegCount = sCount;
        maneuverVertex = mVert;
        maneuverType = mType;
        maneuverStreet = mStreet;
        maneuverExitDeg = mExit;
        maneuverCount = mCount;

        _rebuildDistances();
        bgPolys = [];
        tileToken = "";
        destLatE5 = 0;
        destLonE5 = 0;
        wpCount = 0;
        wpLatE5 = [] as Array<Number>;
        wpLonE5 = [] as Array<Number>;
        wpX = [] as Array<Float>;
        wpY = [] as Array<Float>;
        wpCumDistM = [] as Array<Number>;
        wpVisited = [] as Array<Boolean>;
    }

    public function setRoutingTargets(dLatE5 as Number, dLonE5 as Number, wpsFlat as Array<Number>) as Void {
        destLatE5 = dLatE5;
        destLonE5 = dLonE5;
        var count = wpsFlat.size() / 3;
        if (count > 3) { count = 3; }
        wpCount = count;
        if (count <= 0) {
            wpLatE5 = [] as Array<Number>;
            wpLonE5 = [] as Array<Number>;
            wpX = [] as Array<Float>;
            wpY = [] as Array<Float>;
            wpCumDistM = [] as Array<Number>;
            wpVisited = [] as Array<Boolean>;
            return;
        }
        wpLatE5 = new [count] as Array<Number>;
        wpLonE5 = new [count] as Array<Number>;
        wpX = new [count] as Array<Float>;
        wpY = new [count] as Array<Float>;
        wpCumDistM = new [count] as Array<Number>;
        wpVisited = new [count] as Array<Boolean>;
        for (var i = 0; i < count; i++) {
            var latE = wpsFlat[i * 3];
            var lonE = wpsFlat[i * 3 + 1];
            var cum = wpsFlat[i * 3 + 2];
            wpLatE5[i] = latE;
            wpLonE5[i] = lonE;
            wpCumDistM[i] = cum;
            wpVisited[i] = false;
            var m = latLonToMeters(latE.toDouble() / 100000.0d, lonE.toDouble() / 100000.0d);
            wpX[i] = m[0];
            wpY[i] = m[1];
        }
    }

    public function metersToLatLon(mx as Float, my as Float) as [Double, Double] {
        var lat0 = originLatE5.toDouble() / 100000.0d;
        var lon0 = originLonE5.toDouble() / 100000.0d;
        var cosLat = cosLatE4.toDouble() / 10000.0d;
        var deg2rad = Math.PI / 180.0d;
        var lat = lat0 + (my.toDouble() / 6371000.0d) / deg2rad;
        var lon = lon0 + (mx.toDouble() / (6371000.0d * cosLat)) / deg2rad;
        return [lat, lon];
    }

    public function getDestLatLon() as [Double, Double] {
        if (destLatE5 != 0 || destLonE5 != 0) {
            return [destLatE5.toDouble() / 100000.0d, destLonE5.toDouble() / 100000.0d];
        }
        // Fallback tu dinh cuoi cua tuyen da luu (tuong thich goi cu 0.3.0/0.4.0)
        if (routeVertexCount >= 1 && routePts.size() >= routeVertexCount * ROUTE_STRIDE) {
            var lastIdx = (routeVertexCount - 1) * ROUTE_STRIDE;
            return metersToLatLon(routePts[lastIdx].toFloat(), routePts[lastIdx + 1].toFloat());
        }
        return [originLatE5.toDouble() / 100000.0d, originLonE5.toDouble() / 100000.0d];
    }

    public function markVisitedWaypoints(px as Float, py as Float, progressM as Float, distFromRouteM as Float) as Void {
        for (var i = 0; i < wpCount; i++) {
            if (wpVisited[i]) { continue; }
            var dx = px - wpX[i];
            var dy = py - wpY[i];
            var distSq = dx * dx + dy * dy;
            if (distSq <= 1225.0f) { // <= 35 m
                wpVisited[i] = true;
            } else if (distFromRouteM <= 30.0f && wpCumDistM[i] > 0 && progressM >= (wpCumDistM[i] + 25).toFloat()) {
                wpVisited[i] = true;
            }
        }
    }

    public function getRemainingWaypoints() as Array<Dictionary> {
        var out = [] as Array<Dictionary>;
        for (var i = 0; i < wpCount; i++) {
            if (!wpVisited[i]) {
                out.add({
                    "lat" => wpLatE5[i].toDouble() / 100000.0d,
                    "lon" => wpLonE5[i].toDouble() / 100000.0d
                });
            }
        }
        return out;
    }

    //! Du lieu gia lap du phong (chi dung khi bat che do mo phong & chua co tuyen that).
    public function loadMockDemo() as Void {
        isRealRoute = false;
        hasRoute = true;
        routeCode = "DEMO";
        expiresAt = 0;
        originLatE5 = 2101500;
        originLonE5 = 10585100;
        cosLatE4 = 9335;
        durationSec = 150;

        routePts = [
               0,   0,
               0,  90,
               0, 180,
               0, 240,
             -90, 240,
            -190, 240,
            -280, 240,
            -370, 240,
            -470, 240,
            -470, 330,
            -470, 420,
            -470, 500,
            -560, 500,
            -650, 500,
            -730, 500
        ] as Array<Number>;
        routeVertexCount = 15;

        roadSegs = [
             -180,   40,  220,   40, 1,
             -180,  140,  220,  140, 1,
                0,  240,  240,  240, 2,
                0,  240,    0,  460, 2,
              120,  -40,  120,  460, 1,
             -120,  -40, -120,  460, 1,
             -200,  340,  220,  340, 1,
             -280,  -40, -280,  560, 2,
             -240,   20, -320,  460, 1,
             -170,  120, -390,  360, 1,
             -360,  100, -200,  380, 1,
             -470,   20, -470,  240, 2,
             -470,  240, -760,  240, 2,
             -470,  500, -470,  700, 2,
             -470,  500, -180,  500, 2,
             -730,  240, -730,  700, 2,
             -860,  500, -730,  500, 2
        ] as Array<Number>;
        roadSegCount = 17;

        maneuverVertex = [3, 6, 8, 11, 14] as Array<Number>;
        maneuverType = [TURN_LEFT, TURN_STRAIGHT, TURN_RIGHT, TURN_LEFT, TURN_ARRIVE] as Array<Number>;
        maneuverStreet = [
            "Phố Hàng Bài",
            "Ngã tư Hai Bà Trưng",
            "Phố Lý Thường Kiệt",
            "Phố Quang Trung",
            "Hồ Thiền Quang"
        ] as Array<String>;
        maneuverExitDeg = [270, 270, 0, 270, 270] as Array<Number>;
        maneuverCount = 5;
        nearby = [
            [70, 205, "Phố Huế", 0, 0],
            [-130, 275, "Hai Bà Trưng", 0, 90],
            [-360, 295, "Lý Thường Kiệt", 0, 0],
            [95, 130, "Hồ Thiền Quang", 2, -1],
            [-95, 165, "CV Thống Nhất", 1, -1]
        ];
        bgPolys = [];
        tileToken = "";
        limitsFresh = true;
        trafficAlerts = [
            ALERT_SPEED_LIMIT, 0, 1200, 0, 0, 50, 0, 1, 0,
            1, 180, 180, 0, 180, 50, 0, 1, 0
        ] as Array<Number>;
        trafficCount = 2;
        trafficMask = 127;

        _rebuildDistances();
    }

    public function latLonToMeters(latDeg as Double, lonDeg as Double) as [Float, Float] {
        var lat0 = originLatE5.toDouble() / 100000.0d;
        var lon0 = originLonE5.toDouble() / 100000.0d;
        var cosLat = cosLatE4.toDouble() / 10000.0d;
        var deg2rad = Math.PI / 180.0d;
        var x = ((lonDeg - lon0) * deg2rad * 6371000.0d * cosLat).toFloat();
        var y = ((latDeg - lat0) * deg2rad * 6371000.0d).toFloat();
        return [x, y];
    }

    private function _rebuildDistances() as Void {
        var segCount = routeVertexCount - 1;
        if (segCount < 1) {
            segLen = [] as Array<Float>;
            cumDist = [0.0f] as Array<Float>;
            totalDistM = 0.0f;
            return;
        }
        segLen = new [segCount] as Array<Float>;
        cumDist = new [routeVertexCount] as Array<Float>;
        cumDist[0] = 0.0f;

        var total = 0.0f;
        for (var i = 0; i < segCount; i++) {
            var idx = i * ROUTE_STRIDE;
            var dx = (routePts[idx + 2] - routePts[idx]).toFloat();
            var dy = (routePts[idx + 3] - routePts[idx + 1]).toFloat();
            var d = Math.sqrt(dx * dx + dy * dy).toFloat();
            segLen[i] = d;
            total += d;
            cumDist[i + 1] = total;
        }
        totalDistM = total;
    }

    public function getManeuverDistM(manIdx as Number) as Float {
        if (manIdx < 0 || manIdx >= maneuverCount) {
            return totalDistM;
        }
        var v = maneuverVertex[manIdx];
        if (v < 0) { v = 0; }
        if (v >= cumDist.size()) { v = cumDist.size() - 1; }
        return cumDist[v];
    }
}
