import Toybox.Lang;
import Toybox.System;
import Toybox.Timer;

//! Giai ma goi tuyen va duong pho tu Application.Storage theo tung lat bang Timer (50ms)
//! de tranh watchdog va tranh cap phat lai mang lon (khong dung Array.add).
class RouteDecoder {
    private static const SLICE_MS = 50;
    private static const SEG_PER_SLICE = 35;

    private var _route as RouteData;
    private var _timer as Timer.Timer;
    private var _onReady as Method;
    private var _onError as Method;

    public var isDecoding as Boolean = false;

    // Trang thai giai ma theo lat
    private var _meta as Dictionary? = null;
    private var _fromStaging as Boolean = false;
    private var _phase as Number = 0; // 0=route chunks, 1=street chunks, 2=commit
    private var _rChunks as Number = 0;
    private var _sChunks as Number = 0;
    private var _chunkIdx as Number = 0;
    private var _curPayload as String? = null;
    private var _curPos as Number = 0;
    private var _curLen as Number = 0;

    // Mang cap phat san theo kich thuoc trong manifest
    private var _rPts as Array<Number> = [] as Array<Number>;
    private var _rWrite as Number = 0;
    private var _mVert as Array<Number> = [] as Array<Number>;
    private var _mType as Array<Number> = [] as Array<Number>;
    private var _mStreet as Array<String> = [] as Array<String>;
    private var _mExitDeg as Array<Number> = [] as Array<Number>;
    private var _mWrite as Number = 0;

    private var _traffic as Array<Number> = [] as Array<Number>;
    private var _trafficCount as Number = 0;

    private var _sSegs as Array<Number> = [] as Array<Number>;
    private var _sWrite as Number = 0;
    private var _tStartMs as Number = 0;

    public function initialize(route as RouteData, onReady as Method, onError as Method) {
        _route = route;
        _onReady = onReady;
        _onError = onError;
        _timer = new Timer.Timer();
    }

    public function startDecode() as Void {
        _startDecodeImpl(false);
    }

    public function startDecodeStaged() as Void {
        _startDecodeImpl(true);
    }

    private function _startDecodeImpl(fromStaging as Boolean) as Void {
        stop();
        _fromStaging = fromStaging;
        var meta = fromStaging ? RouteStorage.getStagedMeta() : RouteStorage.getMeta();
        if (meta == null) {
            _onError.invoke("Chưa có dữ liệu tuyến");
            return;
        }
        var rVerts = _getNum(meta, "routeVerts", 0);
        var mCount = _getNum(meta, "maneuverCount", 0);
        var sSegs = _getNum(meta, "streetSegs", 0);
        _rChunks = _getNum(meta, "routeChunks", 0);
        _sChunks = _getNum(meta, "streetChunks", 0);

        if (rVerts < 2 || mCount < 1 || _rChunks < 1) {
            _onError.invoke("Manifest tuyến lỗi");
            return;
        }

        _meta = meta;
        _rPts = new [rVerts * RouteData.ROUTE_STRIDE] as Array<Number>;
        _rWrite = 0;
        _mVert = new [mCount] as Array<Number>;
        _mType = new [mCount] as Array<Number>;
        _mStreet = new [mCount] as Array<String>;
        _mExitDeg = new [mCount] as Array<Number>;
        _mWrite = 0;
        _traffic = [] as Array<Number>;
        _trafficCount = 0;
        _sSegs = new [sSegs * RouteData.ROAD_STRIDE] as Array<Number>;
        _sWrite = 0;

        _phase = 0;
        _chunkIdx = 0;
        _curPayload = null;
        _curPos = 0;
        _curLen = 0;
        isDecoding = true;
        _tStartMs = System.getTimer();
        _timer.start(method(:onSlice), SLICE_MS, true);
    }

    public function stop() as Void {
        if (isDecoding) {
            _timer.stop();
            isDecoding = false;
        }
    }

    public function onSlice() as Void {
        if (!isDecoding) {
            return;
        }
        if (_phase == 0) {
            _sliceRoute();
        } else if (_phase == 1) {
            _sliceStreets();
        } else {
            _finish();
        }
    }

    private function _sliceRoute() as Void {
        if (_curPayload == null) {
            if (_chunkIdx >= _rChunks) {
                _phase = 1;
                _chunkIdx = 0;
                return;
            }
            _curPayload = _fromStaging
                ? RouteStorage.getStagedChunk("route", _chunkIdx)
                : RouteStorage.getChunk("route", _chunkIdx);
            if (_curPayload == null) {
                _fail("Thiếu chunk tuyến");
                return;
            }
            _curPos = 0;
            _curLen = (_curPayload as String).length();
        }

        var s = _curPayload as String;
        var linesDone = 0;
        while (_curPos < _curLen && linesDone < 10) {
            var nl = _indexOfChar(s, "\n", _curPos);
            var endIdx = (nl >= 0) ? nl : _curLen;
            var line = s.substring(_curPos, endIdx);
            _curPos = (nl >= 0) ? (nl + 1) : _curLen;
            if (line != null && line.length() > 2) {
                var prefix = line.substring(0, 2);
                var body = line.substring(2, line.length());
                if (prefix != null && body != null) {
                    if (prefix.equals("V:")) {
                        _parseVertexLine(body);
                    } else if (prefix.equals("M:")) {
                        _parseManeuverLine(body);
                    } else if (prefix.equals("A:")) {
                        _parseTrafficLine(body);
                    }
                }
            }
            linesDone++;
        }

        if (_curPos >= _curLen) {
            _curPayload = null;
            _chunkIdx++;
        }
    }

    private function _sliceStreets() as Void {
        if (_curPayload == null) {
            if (_chunkIdx >= _sChunks) {
                _phase = 2;
                return;
            }
            _curPayload = _fromStaging
                ? RouteStorage.getStagedChunk("streets", _chunkIdx)
                : RouteStorage.getChunk("streets", _chunkIdx);
            if (_curPayload == null) {
                // Streets la phu tro, van cho phep chay neu thieu nhung bao log
                System.println("[GarMap] DECODE missing street chunk " + _chunkIdx);
                _chunkIdx++;
                return;
            }
            _curPos = 0;
            _curLen = (_curPayload as String).length();
        }

        var s = _curPayload as String;
        var count = 0;
        while (_curPos < _curLen && count < SEG_PER_SLICE) {
            var semi = _indexOfChar(s, ";", _curPos);
            var endIdx = (semi >= 0) ? semi : _curLen;
            var tok = s.substring(_curPos, endIdx);
            _curPos = (semi >= 0) ? (semi + 1) : _curLen;
            if (tok != null && tok.length() >= 9) {
                _parseStreetToken(tok);
            }
            count++;
        }

        if (_curPos >= _curLen) {
            _curPayload = null;
            _chunkIdx++;
        }
    }

    private function _finish() as Void {
        stop();
        var meta = _meta as Dictionary;
        var vCount = _rWrite / RouteData.ROUTE_STRIDE;
        var sCount = _sWrite / RouteData.ROAD_STRIDE;
        if (vCount < 2 || _mWrite < 1) {
            if (_fromStaging) {
                RouteStorage.clearStaging();
            }
            _onError.invoke("Giải mã tuyến lỗi");
            return;
        }
        if (_fromStaging) {
            if (!RouteStorage.promoteStagingToActive()) {
                RouteStorage.clearStaging();
                _onError.invoke("Lỗi lưu tuyến mới");
                return;
            }
        }
        var codeObj = meta.get("code");
        var code = (codeObj instanceof String) ? (codeObj as String) : "";
        _route.loadReal(
            code,
            _getNum(meta, "expiresAt", 0),
            _getNum(meta, "originLatE5", 0),
            _getNum(meta, "originLonE5", 0),
            _getNum(meta, "cosLatE4", 9334),
            _getNum(meta, "durationSec", 0),
            _rPts,
            vCount,
            _sSegs,
            sCount,
            _mVert,
            _mType,
            _mStreet,
            _mExitDeg,
            _mWrite
        );

        _route.trafficAlerts = _traffic;
        _route.trafficCount = _trafficCount;
        var labels = meta.get("nearby");
        _route.nearby = labels instanceof Array ? labels : [];
        _route.bgPolys = [];
        var tTok = meta.get("tileToken");
        _route.tileToken = (tTok instanceof String) ? (tTok as String) : "";
        var validUntil = _getNum(meta, "limitsUntil", 0);
        _route.limitsFresh = validUntil >= Toybox.Time.now().value();
        var mode = meta.get("vehicleMode");
        _route.vehicleMode = mode instanceof String ? mode as String : "motorcycle";
        _route.trafficMask = _getNum(meta, "requestedAlertMask", _getNum(meta, "alertMask", 127));

        var wpsFlat = [] as Array<Number>;
        var wpObj = meta.get("waypoints");
        if (wpObj instanceof Array) {
            var wpArr = wpObj as Array;
            var n = wpArr.size();
            if (n >= 3) {
                wpsFlat = new [n] as Array<Number>;
                for (var wi = 0; wi < n; wi++) {
                    var item = wpArr[wi];
                    wpsFlat[wi] = (item instanceof Number) ? (item as Number) : 0;
                }
            }
        }
        _route.setRoutingTargets(
            _getNum(meta, "destLatE5", 0),
            _getNum(meta, "destLonE5", 0),
            wpsFlat
        );

        var dt = System.getTimer() - _tStartMs;
        System.println("[GarMap] DECODE OK" +
            " verts=" + vCount + " mans=" + _mWrite +
            " segs=" + sCount + " alerts=" + _trafficCount + " ms=" + dt);
        _onReady.invoke();
    }

    private function _parseVertexLine(body as String) as Void {
        var pos = 0;
        var len = body.length();
        while (pos < len && _rWrite < _rPts.size()) {
            var comma = _indexOfChar(body, ",", pos);
            var endIdx = (comma >= 0) ? comma : len;
            var numStr = body.substring(pos, endIdx);
            pos = (comma >= 0) ? (comma + 1) : len;
            if (numStr != null && numStr.length() > 0) {
                var n = numStr.toNumber();
                if (n != null) {
                    _rPts[_rWrite] = n;
                    _rWrite++;
                }
            }
        }
    }

    private function _parseManeuverLine(body as String) as Void {
        if (_mWrite >= _mVert.size()) {
            return;
        }
        // Format: vertexIdx;turnType;cumDistM;nextDistM;exitBearingDeg;streetName
        var pos = 0;
        var len = body.length();
        var fields = [0, 3, 0, 0, 0] as Array<Number>;
        for (var i = 0; i < 5; i++) {
            var semi = _indexOfChar(body, ";", pos);
            var endIdx = (semi >= 0) ? semi : len;
            var sub = body.substring(pos, endIdx);
            pos = (semi >= 0) ? (semi + 1) : len;
            if (sub != null && sub.length() > 0) {
                var n = sub.toNumber();
                if (n != null) {
                    fields[i] = n;
                }
            }
        }
        var street = "";
        if (pos < len) {
            var tail = body.substring(pos, len);
            if (tail != null) {
                street = tail;
            }
        }

        _mVert[_mWrite] = fields[0];
        _mType[_mWrite] = fields[1];
        _mExitDeg[_mWrite] = fields[4];
        _mStreet[_mWrite] = street;
        _mWrite++;
    }

    private function _parseTrafficLine(body as String) as Void {
        if (_trafficCount >= RouteData.MAX_TRAFFIC_ALERTS) { return; }
        var fields = new [RouteData.ALERT_STRIDE] as Array<Number>;
        var pos = 0;
        for (var i = 0; i < fields.size(); i++) {
            var separator = _indexOfChar(body, ";", pos);
            if ((separator >= 0) != (i < fields.size() - 1)) { return; }
            var endIdx = separator >= 0 ? separator : body.length();
            var value = body.substring(pos, endIdx);
            if (value == null) { return; }
            var numeric = value.toNumber();
            if (numeric == null) { return; }
            fields[i] = numeric;
            pos = endIdx + 1;
        }
        if (fields[0] < 1 || fields[0] > 7 || fields[1] < 0 || fields[2] < fields[1] ||
            fields[5] < 0 || fields[5] > 150 || fields[6] < -1 || fields[6] > 359 || fields[8] != 1) {
            return;
        }
        if (_trafficCount == 0) {
            _traffic = new [RouteData.MAX_TRAFFIC_ALERTS * RouteData.ALERT_STRIDE] as Array<Number>;
        }
        var base = _trafficCount * RouteData.ALERT_STRIDE;
        for (var i = 0; i < fields.size(); i++) {
            _traffic[base + i] = fields[i];
        }
        _trafficCount++;
    }

    private function _parseStreetToken(tok as String) as Void {
        if (_sWrite + 5 > _sSegs.size()) {
            return;
        }
        var pos = 0;
        var len = tok.length();
        for (var i = 0; i < 5; i++) {
            var comma = _indexOfChar(tok, ",", pos);
            var endIdx = (comma >= 0) ? comma : len;
            var sub = tok.substring(pos, endIdx);
            pos = (comma >= 0) ? (comma + 1) : len;
            if (sub == null || sub.length() == 0) {
                return;
            }
            var n = sub.toNumber();
            if (n == null) {
                return;
            }
            _sSegs[_sWrite + i] = n;
        }
        _sWrite += 5;
    }

    private function _indexOfChar(s as String, ch as String, fromIdx as Number) as Number {
        var sub = s.substring(fromIdx, s.length());
        if (sub == null) {
            return -1;
        }
        var rel = sub.find(ch);
        if (rel == null) {
            return -1;
        }
        return fromIdx + rel;
    }

    private function _getNum(d as Dictionary, key as String, fallback as Number) as Number {
        var v = d.get(key);
        if (v instanceof Number) {
            return v as Number;
        }
        return fallback;
    }

    private function _fail(msg as String) as Void {
        stop();
        if (_fromStaging) {
            RouteStorage.clearStaging();
        }
        System.println("[GarMap] DECODE ERR: " + msg);
        _onError.invoke(msg);
    }
}
