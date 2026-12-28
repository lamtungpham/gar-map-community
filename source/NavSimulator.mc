import Toybox.Attention;
import Toybox.Lang;
import Toybox.Math;
import Toybox.Position;
import Toybox.System;
import Toybox.Timer;

//! Bo dieu khien dan duong (ho tro 2 che do tach biet ro rang):
//! - GPS that (simMode == false): dung Position.enableLocationEvents, chieu len tuyen,
//!   tinh lech tuyen, huong quay lai tuyen, toc do, ETA va canh bao 3 nac.
//! - Mo phong (simMode == true): chay doc tuyen da nap (tuyen that hoac DEMO) de kiem thu simulator.
class NavSimulator {
    private static const TICK_MS = 500;         // 2 Hz nhe cho dong ho MIP
    private static const ARRIVE_HOLD_TICKS = 6; // Dung 3 giay tai dich roi lap lai (chi sim)
    private static const OFF_ROUTE_M = 45.0f;
    private static const TOO_FAR_M = 500.0f;

    // Nguong chong GPS nhay cho Auto-Reroute (khop 1:1 voi planner/src/protocol.mjs RerouteController)
    private static const RR_THR_GOOD_M = 25.0f;
    private static const RR_THR_USABLE_M = 40.0f;
    private static const RR_SUSTAINED_SAMPLES = 3;
    private static const RR_SUSTAINED_MS = 2500;
    private static const RR_MIN_SPEED_MPS = 1.5f;
    private static const RR_MIN_DISP_M = 12.0f;
    private static const RR_NEAR_DEST_M = 50.0f;
    private static const RR_POST_TURN_GRACE_MS = 2000;
    private static const RR_COOLDOWN_MS = 12000;
    private static const RR_BACKOFF_1_MS = 20000;
    private static const RR_BACKOFF_2_MS = 45000;
    private static const RR_MAX_ERR_STREAK = 3;

    // Nguong thoi gian toi diem re (giay) va gioi han khoang cach (met)
    private static const S1_TIME_S = 20.0f;
    private static const S1_MIN_M  = 150.0f;
    private static const S1_MAX_M  = 220.0f;

    private static const S2_TIME_S = 8.0f;
    private static const S2_MIN_M  = 75.0f;
    private static const S2_MAX_M  = 105.0f;

    private static const S3_TIME_S = 3.0f;
    private static const S3_MIN_M  = 28.0f;
    private static const S3_MAX_M  = 45.0f;

    // Muc canh bao thi giac cho the chi dan
    public static const ALERT_NONE     = 0;
    public static const ALERT_PREPARE  = 1;
    public static const ALERT_NEAR     = 2;
    public static const ALERT_IMMINENT = 3;

    private var _route as RouteData;
    private var _gnss as GnssConfig;
    private var _timer as Timer.Timer;
    private var _onTickCb as Method;
    private var _onRerouteCb as Method;

    public var simMode as Boolean = false;
    public var autoRerouteEnabled as Boolean = true;
    public var isRerouting as Boolean = false;
    public var isRunning as Boolean = false;
    public var isPaused as Boolean = false;
    public var lastToggleMs as Number = -10000;
    public var tickCount as Number = 0;

    // Trang thai GPS that
    public var gpsEnabled as Boolean = false;
    public var hasGpsFix as Boolean = false;
    public var gpsQuality as Number = Position.QUALITY_NOT_AVAILABLE;
    public var distFromRouteM as Float = 0.0f;
    public var isOffRoute as Boolean = false;
    public var isTooFarFromRoute as Boolean = false;
    public var returnBearingDeg as Number = 0;

    // Trang thai chuyen dong
    public var progressM as Float = 0.0f;
    public var posX as Float = 0.0f;
    public var posY as Float = 0.0f;
    public var headingRad as Float = 0.0f;       // 0 = Bac, +PI/2 = Dong
    public var targetHeadingRad as Float = 0.0f;

    public var speedKmh as Float = 0.0f;
    public var currentSegIdx as Number = 0;
    public var nextManeuverIdx as Number = 0;
    public var distToTurnM as Float = 0.0f;
    public var remDistM as Float = 0.0f;
    public var etaMin as Number = 0;

    // Trang thai canh bao thi giac
    public var alertStage as Number = ALERT_NONE;
    public var alertFlashTicks as Number = 0;

    // Mang rung & tieng tit cap phat san
    private var _vibeS1 as Array<Attention.VibeProfile>;
    private var _vibeS2 as Array<Attention.VibeProfile>;
    private var _vibeS3 as Array<Attention.VibeProfile>;
    private var _vibeArrive as Array<Attention.VibeProfile>;

    private var _toneS1 as Array<Attention.ToneProfile>;
    private var _toneS2 as Array<Attention.ToneProfile>;
    private var _toneS3 as Array<Attention.ToneProfile>;
    private var _toneArrive as Array<Attention.ToneProfile>;

    private var _stage1Fired as Boolean = false;
    private var _stage2Fired as Boolean = false;
    private var _stage3Fired as Boolean = false;
    private var _lastManeuverIdx as Number = -1;
    private var _arriveHoldCounter as Number = 0;

    public var trafficAlertIdx as Number = -1;
    public var activeSpeedLimit as Number = 0;
    private var _trafficOptions as Number = 15;
    private var _trafficSeen as Array<Boolean> = [] as Array<Boolean>;
    private var _trafficVibe as Array<Attention.VibeProfile>;

    // Trang thai chong GPS nhay cho tu dinh tuyen lai (khong ghi log toa do tho)
    private var _lastGpsLat as Double = 0.0d;
    private var _lastGpsLon as Double = 0.0d;
    public var speedKnown as Boolean = false;
    public var fixSeen as Boolean = false;
    public var searchingSince as Number = 0;
    public var legacyGps as Boolean = false;
    private var _lastOffCue as Number = -30000;
    private var _lastSpeedCue as Number = -30000;
    private var _lastTurnCue as Number = -5000;
    private var _lastFixMs as Number = 0;
    private var _lastSampleMs as Number = 0;
    private var _firstProgress as Float = 0.0f;
    private var _firstOffset as Float = 0.0f;
    public var wrongWay as Boolean = false;
    private var _reverseCandidate as Boolean = false;
    private var _courseStable as Boolean = false;
    private var _offRouteCount as Number = 0;
    private var _offRouteFirstMs as Number = 0;
    private var _offRouteFirstX as Float = 0.0f;
    private var _offRouteFirstY as Float = 0.0f;
    private var _lastManeuverChangeMs as Number = 0;
    private var _lastRerouteMs as Number = -30000;
    private var _rerouteErrStreak as Number = 0;
    private var _rrBlocked as Boolean = false;
    private var _rrBlockX as Float = 0.0f;
    private var _rrBlockY as Float = 0.0f;

    // Thong so render de ghi log dinh ky
    public var lastPointsEval as Number = 0;
    public var lastZoomM as Number = 250;
    public var lastRenderMs as Number = 0;

    public function initialize(route as RouteData, gnss as GnssConfig, onTickCb as Method, onRerouteCb as Method) {
        _route = route;
        _gnss = gnss;
        _onTickCb = onTickCb;
        _onRerouteCb = onRerouteCb;
        _timer = new Timer.Timer();

        reloadTrafficOptions();
        _trafficVibe = [new Attention.VibeProfile(35, 90)] as Array<Attention.VibeProfile>;
        _vibeS1 = [new Attention.VibeProfile(45, 130)] as Array<Attention.VibeProfile>;
        _vibeS2 = [
            new Attention.VibeProfile(65, 120),
            new Attention.VibeProfile(0, 75),
            new Attention.VibeProfile(65, 140)
        ] as Array<Attention.VibeProfile>;
        _vibeS3 = [
            new Attention.VibeProfile(85, 110),
            new Attention.VibeProfile(0, 65),
            new Attention.VibeProfile(85, 110),
            new Attention.VibeProfile(0, 65),
            new Attention.VibeProfile(95, 160)
        ] as Array<Attention.VibeProfile>;
        _vibeArrive = [
            new Attention.VibeProfile(75, 160),
            new Attention.VibeProfile(0, 90),
            new Attention.VibeProfile(75, 220)
        ] as Array<Attention.VibeProfile>;

        _toneS1 = [new Attention.ToneProfile(2200, 100)] as Array<Attention.ToneProfile>;
        _toneS2 = [
            new Attention.ToneProfile(2600, 90),
            new Attention.ToneProfile(0, 70),
            new Attention.ToneProfile(2600, 90)
        ] as Array<Attention.ToneProfile>;
        _toneS3 = [
            new Attention.ToneProfile(3000, 75),
            new Attention.ToneProfile(0, 55),
            new Attention.ToneProfile(3000, 75),
            new Attention.ToneProfile(0, 55),
            new Attention.ToneProfile(3300, 110)
        ] as Array<Attention.ToneProfile>;
        _toneArrive = [
            new Attention.ToneProfile(2400, 110),
            new Attention.ToneProfile(0, 70),
            new Attention.ToneProfile(3200, 160)
        ] as Array<Attention.ToneProfile>;
    }

    public function setSimMode(enabled as Boolean) as Void {
        var changed = (simMode != enabled);
        simMode = enabled;
        if (changed && isRunning) {
            _disableGps();
            if (!simMode) {
                _enableGps();
            }
        }
        System.println("[GarMap] Mode=" + (simMode ? "SIM" : "GPS") +
            "" + " real=" + (_route.isRealRoute ? "1" : "0"));
    }

    public function setAutoRerouteEnabled(enabled as Boolean) as Void {
        autoRerouteEnabled = enabled;
        if (!enabled) {
            _offRouteCount = 0;
        }
    }

    public function onRouteLoaded() as Void {
        wrongWay = false;
        _resetTraffic();
        progressM = 0.0f;
        _lastManeuverIdx = -1;
        _arriveHoldCounter = 0;
        isOffRoute = false;
        isTooFarFromRoute = false;
        distFromRouteM = 0.0f;
        isRerouting = false;
        _resetRerouteState(System.getTimer());
        _resetAlerts();

        if (_route.hasRoute && _route.routeVertexCount >= 2) {
            if (freshFix()) {
                var m = _route.latLonToMeters(_lastGpsLat, _lastGpsLon);
                posX = m[0];
                posY = m[1];
                _projectOntoRoute(posX, posY);
                _updateManeuverFromProgress();
                _updateSegmentHeading();
                if (!isPaused) { _smoothHeading(0.35f); }
            } else {
                fixSeen = false;
                _courseStable = false;
                _updateSimKinematics();
                headingRad = targetHeadingRad;
            }
            if (!simMode && !hasGpsFix) {
                speedKmh = 0.0f;
            }
        }
        if (isRunning && !simMode && !gpsEnabled && _route.hasRoute) {
            _enableGps();
        }
        System.println("[GarMap] Nav bound" +
            " real=" + (_route.isRealRoute ? "1" : "0") +
            " dist=" + _route.totalDistM.toNumber() + "m" +
            " mans=" + _route.maneuverCount +
            " segs=" + _route.roadSegCount);
    }

    public function start() as Void {
        if (!isRunning) {
            isRunning = true;
            _timer.start(method(:onTimer), TICK_MS, true);
            if (!simMode && _route.hasRoute) {
                _enableGps();
            }
            System.println("[GarMap] Nav started mode=" + (simMode ? "SIM" : "GPS"));
        }
    }

    public function stop() as Void {
        if (isRunning) {
            _timer.stop();
            isRunning = false;
            _disableGps();
            System.println("[GarMap] Nav stopped");
        }
    }

    public function applyGnssModeChange() as Void {
        if (isRunning && !simMode) {
            // Tat listener cu truoc khi bat cau hinh moi; khong xoa tuyen, maneuver hay co canh bao.
            _disableGps();
            if (_route.hasRoute) {
                _enableGps();
            }
        }
        System.println("[GarMap] GNSS mode applied=" + _gnss.getModeShort(_gnss.getSelectedMode()) +
            " simMode=" + (simMode ? "1" : "0") +
            "" +
            " turn#" + nextManeuverIdx);
    }

    private function _enableGps() as Void {
        if (!(Position has :enableLocationEvents)) {
            return;
        }
        if (gpsEnabled) {
            _disableGps();
        }
        searchingSince = System.getTimer();
        legacyGps = false;
        var cfg = _gnss.getResolvedConfiguration();
        var modeShort = _gnss.getModeShort(_gnss.getSelectedMode());
        if (cfg != null) {
            var opts = {
                :acquisitionType => Position.LOCATION_CONTINUOUS,
                :configuration => cfg
            };
            try {
                Position.enableLocationEvents(opts, method(:onPosition));
                gpsEnabled = true;
                hasGpsFix = false;
                System.println("[GarMap] GNSS enabled mode=" + modeShort + " cfg=" + cfg.toString());
                return;
            } catch (ex) {
                System.println("[GarMap] GNSS cfg failed (" + ex.getErrorMessage() + ") -> legacy fallback");
            }
        }
        legacyGps = true;
        Position.enableLocationEvents(Position.LOCATION_CONTINUOUS, method(:onPosition));
        gpsEnabled = true;
        hasGpsFix = false;
        System.println("[GarMap] GNSS enabled mode=" + modeShort + " cfg=LEGACY");
    }

    private function _disableGps() as Void {
        hasGpsFix = false;
        if (gpsEnabled && (Position has :enableLocationEvents)) {
            Position.enableLocationEvents(Position.LOCATION_DISABLE, method(:onPosition));
            gpsEnabled = false;
            System.println("[GarMap] GPS disabled");
        }
    }

    public function togglePause() as Void {
        _offRouteCount = 0;
        isPaused = !isPaused;
        lastToggleMs = System.getTimer();
        System.println("[GarMap] State=" + (isPaused ? "PAUSED" : "RUNNING") +
            " mode=" + (simMode ? "SIM" : "GPS") +
            " progress=" + progressM.toNumber() + "m" +
            " hdg=" + _radToDeg(headingRad) + " tgt=" + _radToDeg(targetHeadingRad));
        _onTickCb.invoke();
    }

    public function onRerouteApplied() as Void {
        wrongWay = false;
        _resetTraffic();
        var nowMs = System.getTimer();
        isRerouting = false;
        _rerouteErrStreak = 0;
        _rrBlocked = false;
        _offRouteCount = 0;
        _lastRerouteMs = nowMs;
        _lastManeuverChangeMs = nowMs;
        _lastManeuverIdx = -1;
        _arriveHoldCounter = 0;
        isOffRoute = false;
        isTooFarFromRoute = false;
        _resetAlerts();

        if (_route.hasRoute && _route.routeVertexCount >= 2) {
            if (hasGpsFix) {
                var m = _route.latLonToMeters(_lastGpsLat, _lastGpsLon);
                posX = m[0];
                posY = m[1];
                _projectOntoRoute(posX, posY);
                _updateManeuverFromProgress();
                _updateSegmentHeading();
                if (!isPaused) { _smoothHeading(0.35f); }
            } else {
                progressM = 0.0f;
                _updateSimKinematics();
                headingRad = targetHeadingRad;
            }
        }
        System.println("[GarMap] REROUTE APPLIED" +
            " dist=" + _route.totalDistM.toNumber() + "m" +
            " mans=" + _route.maneuverCount +
            " remWps=" + _route.getRemainingWaypoints().size());
    }

    public function onRerouteFailed() as Void {
        var nowMs = System.getTimer();
        isRerouting = false;
        _offRouteCount = 0;
        _rerouteErrStreak++;
        _lastRerouteMs = nowMs;
        if (_rerouteErrStreak >= RR_MAX_ERR_STREAK) {
            _rrBlocked = true;
            _rrBlockX = posX;
            _rrBlockY = posY;
        }
        System.println("[GarMap] REROUTE FAILED streak=" + _rerouteErrStreak + " blocked=" + (_rrBlocked ? "1" : "0"));
    }

    private function _resetRerouteState(nowMs as Number) as Void {
        _offRouteCount = 0;
        _offRouteFirstMs = nowMs;
        _offRouteFirstX = posX;
        _offRouteFirstY = posY;
        _lastManeuverChangeMs = nowMs;
        _lastRerouteMs = nowMs - RR_COOLDOWN_MS - 1;
        _rerouteErrStreak = 0;
        _rrBlocked = false;
    }

    public function freshFix() as Boolean {
        return !simMode && hasGpsFix && gpsQuality >= Position.QUALITY_USABLE &&
            System.getTimer() - _lastFixMs <= 6000;
    }

    public function manualReroute() as Boolean {
        if (!freshFix() || !_route.isRealRoute || isRerouting) { return false; }
        _offRouteCount = 0;
        _onRerouteCb.invoke(_lastGpsLat, _lastGpsLon);
        return isRerouting;
    }

    public static function excessiveJump(dx as Float, dy as Float, elapsed as Number) as Boolean {
        if (elapsed < 0 || elapsed > 6000) { return false; }
        var maxM = 18.0f + 0.055f * elapsed.toFloat();
        return dx * dx + dy * dy > maxM * maxM;
    }

    public function onPosition(info as Position.Info) as Void {
        if (simMode || !_route.hasRoute || _route.routeVertexCount < 2) {
            return;
        }
        gpsQuality = info.accuracy;
        if (info.position == null ||
            info.accuracy == Position.QUALITY_NOT_AVAILABLE ||
            info.accuracy < Position.QUALITY_USABLE) {
            hasGpsFix = false;
            _offRouteCount = 0;
            _onTickCb.invoke();
            return;
        }

        var now = System.getTimer();
        var pos = info.position;
        if (pos == null) {
            hasGpsFix = false;
            _offRouteCount = 0;
            _onTickCb.invoke();
            return;
        }
        var deg = pos.toDegrees();
        var m = _route.latLonToMeters(deg[0], deg[1]);
        var dx = m[0] - posX;
        var dy = m[1] - posY;
        var age = now - _lastFixMs;
        if (fixSeen && excessiveJump(dx, dy, age)) {
            hasGpsFix = false;
            _offRouteCount = 0;
            _onTickCb.invoke();
            return;
        }
        speedKnown = info.speed != null && (info.speed as Float) >= 0.0f;
        if (fixSeen && age < 6000 && speedKnown && (info.speed as Float) < 0.5f && dx*dx+dy*dy < 16.0f) {
            m[0] = posX;
            m[1] = posY;
        } else {
            _lastGpsLat = deg[0];
            _lastGpsLon = deg[1];
        }
        _lastFixMs = now;
        hasGpsFix = true;
        fixSeen = true;
        posX = m[0];
        posY = m[1];

        if (info.speed != null && (info.speed as Float) >= 0.0f) {
            speedKmh = (info.speed as Float) * 3.6f;
        } else {
            speedKmh = 0.0f;
        }
        if (!isPaused) {
            _projectOntoRoute(posX, posY);
            _route.markVisitedWaypoints(posX, posY, progressM, distFromRouteM);
            _updateManeuverFromProgress();
            _updateSegmentHeading();
            var roadHeading = targetHeadingRad;
            var walking = _route.vehicleMode.equals("pedestrian");
            var course = info.heading;
            var reverse = false;
            if (course != null && speedKmh >= (walking ? 3.6f : 7.2f)) {
                targetHeadingRad = course as Float;
                _courseStable = true;
                reverse = gpsQuality >= Position.QUALITY_GOOD && speedKmh >= 10.8f &&
                    Math.cos(targetHeadingRad - roadHeading) < -0.707f;
                // Ignore small course jitter. Always interpolate over the shorter arc.
                if (Math.cos(targetHeadingRad - headingRad) < (walking ? 0.985f : 0.997f)) {
                    _smoothHeading(walking ? 0.28f : 0.55f);
                }
            } else if (!_courseStable || speedKmh >= 3.6f) {
                _smoothHeading(0.30f);
            } else {
                targetHeadingRad = headingRad;
            }
            wrongWay = reverse && _reverseCandidate && _offRouteCount > 0;
            if (!reverse && !isOffRoute && !isTooFarFromRoute) {
                _checkTurnAlerts(speedKmh / 3.6f);
            }
            if (!reverse) { _checkTraffic(); }
            else { activeSpeedLimit = 0; trafficAlertIdx = -1; }
            _evaluateReroute(_lastFixMs, speedKmh / 3.6f, reverse);
        } else {
            _projectOntoRoute(posX, posY);
            _updateManeuverFromProgress();
            _offRouteCount = 0;
        }
        _onTickCb.invoke();
    }

    private function _evaluateReroute(nowMs as Number, speedMps as Float, reverse as Boolean) as Void {
        if (!autoRerouteEnabled || !_route.isRealRoute || isPaused || isRerouting || !hasGpsFix) {
            _offRouteCount = 0;
            return;
        }
        if (gpsQuality < Position.QUALITY_USABLE) {
            _offRouteCount = 0;
            return;
        }
        if (remDistM <= RR_NEAR_DEST_M && distFromRouteM <= RR_NEAR_DEST_M) {
            _offRouteCount = 0;
            return;
        }
        if (_rrBlocked) {
            var bdx = posX - _rrBlockX;
            var bdy = posY - _rrBlockY;
            if ((bdx * bdx + bdy * bdy) >= 1600.0f) { // moved >= 40 m
                _rrBlocked = false;
                _rerouteErrStreak = 0;
            } else {
                return;
            }
        }
        if (distFromRouteM < 80.0f && (nowMs - _lastManeuverChangeMs) < RR_POST_TURN_GRACE_MS) {
            _offRouteCount = 0;
            return;
        }
        var minWait = RR_COOLDOWN_MS;
        if (_rerouteErrStreak == 1) { minWait = RR_BACKOFF_1_MS; }
        else if (_rerouteErrStreak >= 3) { minWait = 90000; }
        else if (_rerouteErrStreak == 2) { minWait = RR_BACKOFF_2_MS; }
        if ((nowMs - _lastRerouteMs) < minWait) {
            return;
        }

        var thr = (gpsQuality >= Position.QUALITY_GOOD) ? RR_THR_GOOD_M : RR_THR_USABLE_M;
        reverse = reverse && distFromRouteM <= thr;
        if (nowMs - _lastSampleMs > 3000 || reverse != _reverseCandidate) { _offRouteCount = 0; }
        _lastSampleMs = nowMs;
        _reverseCandidate = reverse;
        if (!reverse && distFromRouteM <= thr) {
            _offRouteCount = 0;
            return;
        }

        if (_offRouteCount == 0) {
            _firstProgress = progressM;
            _firstOffset = distFromRouteM;
            _offRouteFirstMs = nowMs;
            _offRouteFirstX = posX;
            _offRouteFirstY = posY;
            _offRouteCount = 1;
            System.println("[GarMap] REROUTE pending 1/" + RR_SUSTAINED_SAMPLES +
                " off=" + distFromRouteM.toNumber() + "m thr=" + thr.toNumber() + "m");
            return;
        }

        _offRouteCount++;
        var sustainedMs = nowMs - _offRouteFirstMs;
        var dx = posX - _offRouteFirstX;
        var dy = posY - _offRouteFirstY;
        var dispSq = dx * dx + dy * dy;
        var walking = _route.vehicleMode.equals("pedestrian");
        var minDisp = walking ? 8.0f : RR_MIN_DISP_M;
        var moving = speedMps >= (walking ? 0.8f : RR_MIN_SPEED_MPS) && dispSq >= minDisp * minDisp;
        if (reverse) {
            moving = moving && _firstProgress - progressM >= 12.0f;
        } else {
            moving = moving && (distFromRouteM >= _firstOffset + 6.0f || distFromRouteM >= 55.0f);
        }
        if (!moving) {
            return;
        }
        if (_offRouteCount >= RR_SUSTAINED_SAMPLES && sustainedMs >= RR_SUSTAINED_MS) {
            _offRouteCount = 0;
            System.println("[GarMap] REROUTE TRIGGER off=" + distFromRouteM.toNumber() +
                "m thr=" + thr.toNumber() + "m sustained=" + sustainedMs + "ms");
            _onRerouteCb.invoke(_lastGpsLat, _lastGpsLon);
        }
    }

    public function onTimer() as Void {
        tickCount++;
        if (!_route.hasRoute && tickCount % 20 == 0) { _onTickCb.invoke(); }
        if (!simMode && hasGpsFix && !freshFix()) {
            hasGpsFix = false;
            _offRouteCount = 0;
            _onTickCb.invoke();
        }
        if (!_route.hasRoute || _route.routeVertexCount < 2) {
            return;
        }

        if (!isPaused) {
            if (alertFlashTicks > 0) {
                alertFlashTicks--;
            }

            if (simMode) {
                if (_arriveHoldCounter > 0) {
                    _arriveHoldCounter--;
                    if (_arriveHoldCounter == 0) {
                        progressM = 0.0f;
                        _lastManeuverIdx = -1;
                        _resetAlerts();
                        wrongWay = false;
                        _resetTraffic();
                        _updateSimKinematics();
                        headingRad = targetHeadingRad;
                        System.println("[GarMap] Loop restart");
                    }
                } else {
                    if (distToTurnM < 45.0f) {
                        speedKmh = 20.0f;
                    } else if (distToTurnM < 100.0f) {
                        speedKmh = 26.0f;
                    } else {
                        speedKmh = 32.0f;
                    }

                    var dtSec = TICK_MS.toFloat() / 1000.0f;
                    var speedMps = speedKmh / 3.6f;
                    progressM += speedMps * dtSec;

                    if (progressM >= _route.totalDistM) {
                        progressM = _route.totalDistM;
                        _arriveHoldCounter = ARRIVE_HOLD_TICKS;
                        alertStage = ALERT_IMMINENT;
                        alertFlashTicks = 6;
                        _emitAlert("ARRIVE", _vibeArrive, "2x_75", _toneArrive, "2x_2400_3200", true);
                    } else {
                        _updateSimKinematics();
                        _smoothHeading(0.58f);
                        _checkTurnAlerts(speedMps);
                        _checkTraffic();
                    }
                }
            }
        }

        if (tickCount % 10 == 0) {
            var stats = System.getSystemStats();
            var freeKb = stats.freeMemory / 1024;
            var totalKb = stats.totalMemory / 1024;
            var usedKb = stats.usedMemory / 1024;
            var hdgDeg = _radToDeg(headingRad);
            var tgtDeg = _radToDeg(targetHeadingRad);
            var errDeg = _angleDiffDeg(tgtDeg, hdgDeg);
            System.println(
                "[GarMap] t=" + tickCount +
                " mode=" + (simMode ? "SIM" : (hasGpsFix ? "GPS" : "GPS_WAIT")) +
                " mem=" + usedKb + "used/" + freeKb + "free/" + totalKb + "totalKB" +
                " pts=" + lastPointsEval +
                " ms=" + lastRenderMs +
                " z=" + lastZoomM + "m" +
                " hdg=" + hdgDeg + "/" + tgtDeg + "(err=" + errDeg + ")" +
                " turn#" + nextManeuverIdx +
                " dist=" + distToTurnM.toNumber() + "m" +
                " stg=" + alertStage +
                " state=" + (isPaused ? "PAUSE" : "RUN")
            );
        }

        // Khi cho GPS trong nha, chi ve lai 1 Hz thay vi 2 Hz de giam tai watchdog.
        if (!simMode && !hasGpsFix && tickCount % 2 != 0) {
            return;
        }
        _onTickCb.invoke();
    }

    public function reloadTrafficOptions() as Void {
        _trafficOptions = RouteStorage.getTrafficOptions();
        trafficAlertIdx = -1;
        activeSpeedLimit = 0;
    }

    public function isTrafficTypeEnabled(kind as Number) as Boolean {
        if (kind <= 2) { return (_trafficOptions & 1) != 0; }
        if (kind == RouteData.ALERT_SPEED_LIMIT) { return (_trafficOptions & 2) != 0; }
        return true;
    }

    private function _resetTraffic() as Void {
        trafficAlertIdx = -1;
        activeSpeedLimit = 0;
        _trafficSeen = new [_route.trafficCount] as Array<Boolean>;
        for (var i = 0; i < _trafficSeen.size(); i++) {
            _trafficSeen[i] = false;
        }
    }

    private function _checkTraffic() as Void {
        trafficAlertIdx = -1;
        activeSpeedLimit = 0;
        if (isPaused || (!simMode && (!hasGpsFix || gpsQuality < Position.QUALITY_USABLE ||
            distFromRouteM > 24.0f))) {
            return;
        }
        var alerts = _route.trafficAlerts;
        for (var i = 0; i < _route.trafficCount; i++) {
            var offset = i * RouteData.ALERT_STRIDE;
            var kind = alerts[offset];
            if (!isTrafficTypeEnabled(kind)) { continue; }
            var ahead = alerts[offset + 1].toFloat() - progressM;
            if (ahead > 300.0f) { break; }
            if (kind == RouteData.ALERT_SPEED_LIMIT) {
                if (_route.limitsFresh && alerts[offset+7] > 0 && ahead <= 0.0f && progressM < alerts[offset + 2].toFloat()) {
                    activeSpeedLimit = alerts[offset + 5];
                }
            } else if (ahead >= -8.0f && trafficAlertIdx < 0) {
                trafficAlertIdx = i;
            }
        }
        var now = System.getTimer();
        if (activeSpeedLimit > 0 && speedKmh > activeSpeedLimit + 3 && now - _lastSpeedCue >= 30000 &&
            now - _lastTurnCue > 3000 && trafficAlertIdx < 0 && distToTurnM > 55) {
            _lastSpeedCue = now;
            _emitAlert("SPEED", _vibeS2, "2", _toneArrive, "high", false);
        }
        if (trafficAlertIdx < 0 || _trafficSeen[trafficAlertIdx] || speedKmh < 4.0f ||
            (distToTurnM < 55.0f && distToTurnM >= 0.0f)) {
            return;
        }
        _trafficSeen[trafficAlertIdx] = true;
        var ds = System.getDeviceSettings();
        if ((ds has :doNotDisturb) && ds.doNotDisturb) { return; }
        var vibe = (_trafficOptions & 8) != 0 && (Attention has :vibrate) &&
            (!(ds has :vibrateOn) || ds.vibrateOn);
        var tone = (_trafficOptions & 4) != 0 && (Attention has :playTone) &&
            (!(ds has :tonesOn) || ds.tonesOn);
        if (vibe) { Attention.vibrate(_trafficVibe); }
        if (tone) { Attention.playTone(Attention.TONE_ALERT_LO); }
        System.println("[GarMap] TRAFFIC cue type=" + alerts[trafficAlertIdx * RouteData.ALERT_STRIDE] +
            " vibe=" + vibe + " tone=" + tone);
    }

    private function _resetAlerts() as Void {
        _stage1Fired = false;
        _stage2Fired = false;
        _stage3Fired = false;
        alertStage = ALERT_NONE;
        alertFlashTicks = 0;
    }

    private function _projectOntoRoute(px as Float, py as Float) as Void {
        var rPts = _route.routePts;
        var segCount = _route.routeVertexCount - 1;
        var bestDistSq = 1.0e15f;
        var bestSeg = 0;
        var bestProg = 0.0f;
        var bestCx = rPts[0].toFloat();
        var bestCy = rPts[1].toFloat();

        for (var i = 0; i < segCount; i++) {
            var idx = i * RouteData.ROUTE_STRIDE;
            var x0 = rPts[idx].toFloat();
            var y0 = rPts[idx + 1].toFloat();
            var x1 = rPts[idx + 2].toFloat();
            var y1 = rPts[idx + 3].toFloat();
            var vx = x1 - x0;
            var vy = y1 - y0;
            var lenSq = vx * vx + vy * vy;
            var t = 0.0f;
            if (lenSq > 0.001f) {
                t = ((px - x0) * vx + (py - y0) * vy) / lenSq;
                if (t < 0.0f) { t = 0.0f; }
                else if (t > 1.0f) { t = 1.0f; }
            }
            var cx = x0 + vx * t;
            var cy = y0 + vy * t;
            var dx = px - cx;
            var dy = py - cy;
            var dSq = dx * dx + dy * dy;
            if (dSq < bestDistSq) {
                bestDistSq = dSq;
                bestSeg = i;
                bestProg = _route.cumDist[i] + _route.segLen[i] * t;
                bestCx = cx;
                bestCy = cy;
            }
        }

        currentSegIdx = bestSeg;
        progressM = bestProg;
        distFromRouteM = Math.sqrt(bestDistSq).toFloat();
        var wasOff = isOffRoute;
        isOffRoute = (distFromRouteM > OFF_ROUTE_M);
        if (!wasOff && isOffRoute && hasGpsFix && !isPaused && System.getTimer() - _lastOffCue > 30000) {
            _lastOffCue = System.getTimer();
            _emitAlert("OFF_ROUTE", _vibeArrive, "2", _toneS1, "low", false);
        }
        isTooFarFromRoute = (distFromRouteM > TOO_FAR_M);
        returnBearingDeg = _radToDeg(Math.atan2(bestCx - px, bestCy - py).toFloat());
    }

    private function _updateSimKinematics() as Void {
        var segCount = _route.routeVertexCount - 1;
        var segIdx = segCount - 1;
        for (var i = 0; i < segCount; i++) {
            if (progressM <= _route.cumDist[i + 1]) {
                segIdx = i;
                break;
            }
        }
        currentSegIdx = segIdx;

        var segStartDist = _route.cumDist[segIdx];
        var len = _route.segLen[segIdx];
        var t = 0.0f;
        if (len > 0.001f) {
            t = (progressM - segStartDist) / len;
        }
        if (t < 0.0f) { t = 0.0f; }
        if (t > 1.0f) { t = 1.0f; }

        var pIdx = segIdx * RouteData.ROUTE_STRIDE;
        var x0 = _route.routePts[pIdx].toFloat();
        var y0 = _route.routePts[pIdx + 1].toFloat();
        var x1 = _route.routePts[pIdx + 2].toFloat();
        var y1 = _route.routePts[pIdx + 3].toFloat();

        posX = x0 + (x1 - x0) * t;
        posY = y0 + (y1 - y0) * t;

        _updateSegmentHeading();
        _updateManeuverFromProgress();
    }

    private function _updateSegmentHeading() as Void {
        var pIdx = currentSegIdx * RouteData.ROUTE_STRIDE;
        if (pIdx + 3 >= _route.routePts.size()) {
            return;
        }
        var x0 = _route.routePts[pIdx].toFloat();
        var y0 = _route.routePts[pIdx + 1].toFloat();
        var x1 = _route.routePts[pIdx + 2].toFloat();
        var y1 = _route.routePts[pIdx + 3].toFloat();
        if (x1 != x0 || y1 != y0) {
            targetHeadingRad = Math.atan2(x1 - x0, y1 - y0).toFloat();
        }
    }

    private function _updateManeuverFromProgress() as Void {
        if (_route.maneuverCount <= 0) {
            return;
        }
        var mIdx = _route.maneuverCount - 1;
        for (var m = 0; m < _route.maneuverCount; m++) {
            var mDist = _route.getManeuverDistM(m);
            if (mDist > progressM + 1.0f) {
                mIdx = m;
                break;
            }
        }

        if (mIdx != _lastManeuverIdx) {
            _lastManeuverIdx = mIdx;
            _lastManeuverChangeMs = System.getTimer();
            _offRouteCount = 0;
            _resetAlerts();
            System.println("[GarMap] Next maneuver #" + mIdx +
                " type=" + _route.maneuverType[mIdx] +
                " tgt=" + _radToDeg(targetHeadingRad));
        }

        nextManeuverIdx = mIdx;
        distToTurnM = _route.getManeuverDistM(mIdx) - progressM;
        if (distToTurnM < 0.0f) {
            distToTurnM = 0.0f;
        }

        remDistM = _route.totalDistM - progressM;
        if (remDistM < 0.0f) {
            remDistM = 0.0f;
        }

        if (!simMode && !hasGpsFix) {
            // Khong bia ETA khi chua co dinh vi thuc te
            etaMin = -1;
        } else {
            var walking = _route.vehicleMode.equals("pedestrian");
            var avgMps = walking ? 1.3f : 7.22f;
            if (_route.durationSec > 10 && _route.totalDistM > 10.0f) {
                avgMps = _route.totalDistM / _route.durationSec.toFloat();
                if (avgMps < 0.5f) { avgMps = 0.5f; }
                if (avgMps > 20.0f) { avgMps = 20.0f; }
            }
            var curMps = speedKmh / 3.6f;
            var estMps = (curMps >= 1.7f) ? (avgMps * 0.6f + curMps * 0.4f) : avgMps;
            var sec = remDistM / estMps;
            etaMin = Math.ceil(sec / 60.0f).toNumber();
            if (etaMin < 1 && remDistM > 5.0f) {
                etaMin = 1;
            }
        }
    }

    private function _smoothHeading(alpha as Float) as Void {
        var pi = Math.PI.toFloat();
        var twoPi = pi * 2.0f;
        var diff = targetHeadingRad - headingRad;
        while (diff > pi) {
            diff -= twoPi;
        }
        while (diff < -pi) {
            diff += twoPi;
        }
        if (diff > -0.03f && diff < 0.03f) {
            headingRad = targetHeadingRad;
        } else {
            headingRad += diff * alpha;
        }
    }

    private function _clamp(v as Float, minV as Float, maxV as Float) as Float {
        if (v < minV) { return minV; }
        if (v > maxV) { return maxV; }
        return v;
    }

    private function _checkTurnAlerts(speedMps as Float) as Void {
        if (isPaused || _route.maneuverCount <= 0) {
            return;
        }
        var mType = _route.maneuverType[nextManeuverIdx];
        var now = System.getTimer();
        if (now - _lastTurnCue < 1800) { return; }
        if (mType == RouteData.TURN_ARRIVE && distToTurnM <= 10 && !_stage3Fired && !simMode) {
            _lastTurnCue = now;
            _stage3Fired = true;
            _emitAlert("ARRIVE", _vibeArrive, "2", _toneArrive, "high", true);
        }
        if (mType == RouteData.TURN_ARRIVE || distToTurnM <= 0.0f) {
            return;
        }

        var useSpeed = (speedMps >= 1.5f);
        var thr1 = useSpeed ? _clamp(speedMps * S1_TIME_S, S1_MIN_M, S1_MAX_M) : 200.0f;
        var thr2 = useSpeed ? _clamp(speedMps * S2_TIME_S, S2_MIN_M, S2_MAX_M) : 80.0f;
        var thr3 = useSpeed ? _clamp(speedMps * S3_TIME_S, S3_MIN_M, S3_MAX_M) : 30.0f;

        if (_route.vehicleMode.equals("pedestrian")) {
            thr1 = 65.0f; thr2 = 30.0f; thr3 = 10.0f;
        }
        if (!_stage3Fired && distToTurnM <= thr3) {
            _lastTurnCue = now;
            _stage1Fired = true;
            _stage2Fired = true;
            _stage3Fired = true;
            alertStage = ALERT_IMMINENT;
            alertFlashTicks = 8;
            var pattern = mType == RouteData.TURN_LEFT ? _vibeS2 : (mType == RouteData.TURN_STRAIGHT ? _vibeS1 : _vibeS3);
            _emitAlert("3_IMMINENT", pattern, "turn", _toneS3, "3x_3000_3300", true);
        } else if (!_stage2Fired && distToTurnM <= thr2) {
            _stage1Fired = true;
            _stage2Fired = true;
            alertStage = ALERT_NEAR;
            alertFlashTicks = 6;
            _lastTurnCue = now;
            _emitAlert("2_NEAR", _vibeS2, "2x_65_65", _toneS2, "2x_2600", true);
        } else if (!_stage1Fired && distToTurnM <= thr1) {
            _stage1Fired = true;
            alertStage = ALERT_PREPARE;
            alertFlashTicks = 0;
            _lastTurnCue = now;
            _emitAlert("1_PREPARE", _vibeS1, "1x_45", _toneS1, "1x_2200", false);
        }
    }

    private function _emitAlert(
        stageTag as String,
        vibePattern as Array<Attention.VibeProfile>,
        vibeDesc as String,
        tonePattern as Array<Attention.ToneProfile>,
        toneDesc as String,
        wantBacklight as Boolean
    ) as Void {
        var ds = System.getDeviceSettings();
        var dnd = (ds has :doNotDisturb) && ds.doNotDisturb;
        var canVibe = (_trafficOptions & 8) != 0 && !dnd && (Attention has :vibrate) && (!(ds has :vibrateOn) || ds.vibrateOn);
        var canTone = (_trafficOptions & 4) != 0 && !dnd && (Attention has :playTone) && (Attention has :ToneProfile) && (!(ds has :tonesOn) || ds.tonesOn);
        var canBl = !dnd && wantBacklight && (Attention has :backlight);

        var ttcStr = "?";
        var speedMps = speedKmh / 3.6f;
        if (speedMps >= 0.5f) {
            ttcStr = (distToTurnM / speedMps).format("%.1f");
        }

        System.println(
            "[GarMap] ALERT stage=" + stageTag +
            " turn#" + nextManeuverIdx +
            " dist=" + distToTurnM.toNumber() + "m" +
            " ttc=" + ttcStr + "s" +
            " vibe=" + (canVibe ? vibeDesc : "OFF") +
            " tone=" + (canTone ? toneDesc : "OFF") +
            " bl=" + (canBl ? "1" : "0") +
            " dnd=" + (dnd ? "1" : "0")
        );

        if (canVibe) {
            Attention.vibrate(vibePattern);
        }
        if (canTone) {
            try {
                Attention.playTone({ :toneProfile => tonePattern });
            } catch (ex) {
                System.println("[GarMap] ToneProfile ERR: " + ex.getErrorMessage());
            }
        }
        if (canBl) {
            try {
                Attention.backlight(true);
            } catch (ex) {
                System.println("[GarMap] Backlight ERR: " + ex.getErrorMessage());
            }
        }
    }

    private function _radToDeg(rad as Float) as Number {
        var deg = (rad * 180.0f / Math.PI.toFloat()).toNumber();
        while (deg < 0) { deg += 360; }
        while (deg >= 360) { deg -= 360; }
        return deg;
    }

    private function _angleDiffDeg(a as Number, b as Number) as Number {
        var d = a - b;
        while (d > 180) { d -= 360; }
        while (d < -180) { d += 360; }
        return d;
    }
}
