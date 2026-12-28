import Toybox.Graphics;
import Toybox.Lang;
import Toybox.WatchUi;

//! Man hinh chinh cua Watch App hien thi ban do vector track-up va the chi dan.
class MapView extends WatchUi.View {
    private var _sim as NavSimulator;
    private var _renderer as MapRenderer;

    public function initialize(sim as NavSimulator, renderer as MapRenderer) {
        WatchUi.View.initialize();
        _sim = sim;
        _renderer = renderer;
    }

    public function onShow() as Void {
        _sim.start();
    }

    // Menu che bản đồ vẫn cần GPS. GarMapApp.onStop kết thúc phiên định vị.

    public function onUpdate(dc as Graphics.Dc) as Void {
        _renderer.render(dc, _sim);
    }
}
