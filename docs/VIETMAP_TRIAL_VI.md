# Tích hợp VIETMAP API Trial vào GarMap

> Ngày kiểm chứng tài liệu chính thức: **2026-12-28**  
> Trạng thái kiểm chứng live: **`VIETMAP_API_KEY` là tùy chọn do người vận hành tự cấu hình**; **`VIETMAP_TILE_KEY` cũng là tùy chọn** (backend đang dùng `osmfr-stitched-256` / OpenFreeMap mặc định, sẵn sàng tự fallback về `osmfr` khi hết quota `423`).

### Tùy chọn `VIETMAP_TILE_KEY` (thêm từ `0.5.2`)
- **Đồng hồ (`GET /api/map/tile`):** khi đặt biến môi trường `VIETMAP_TILE_KEY` trên backend tự deploy, backend gọi Vietmap Static Map API (`POST /api/maps/statics/tm`, `256×256`), tiền lượng tử hóa phẳng chuẩn `ARGB2222` (không nhiễu hạt) và đặt trần mặc định `VIETMAP_TILE_DAILY_CAP=400` lượt/ngày. Khi gặp `401`/`403` (cooldown `15 phút`), `423` hết quota Trial (cooldown `6 giờ`), `429` (cooldown `10 phút`) hoặc lỗi mạng, tự động rơi ngay về **OpenStreetMap France (`osmfr-stitched-256`)**.
- **Web Planner (`GET /api/map/web-style`):** chỉ trả URL `style.json` (`lm` Sáng / `dm` Tối) cho request cùng origin `garmap.example.com` (`Cache-Control: no-store`); nếu thiếu key, hết quota hoặc lỗi từ `maps.vietmap.vn`, tự quay về OpenFreeMap `liberty`. Nhớ **giới hạn domain backend của bạn** cho `Tilemap Key` trong Vietmap Console.

## 1. Tài liệu chính thức đã đối chiếu

- Route v4 (`GET https://maps.vietmap.vn/api/route/v4`): `https://maps.vietmap.vn/docs/map-api/route-v4/` (tham số `apikey`, `point=lat,lng`, `points_encoded=false|true`, `vehicle=car|motorcycle|truck|container`, `annotations=toll,congestion,congestion_distance`).
- Autocomplete v4 (`GET https://maps.vietmap.vn/api/autocomplete/v4`) và Search v4 (`GET https://maps.vietmap.vn/api/search/v4`): trả `ref_id` (**không** trả `lat`/`lng` trực tiếp).
- Place v4 (`GET https://maps.vietmap.vn/api/place/v4`): nhận `refid` để đổi sang `{ name, display, lat, lng }`.
- Mã lỗi chính thức:
  - `401` (body rỗng): thiếu key, sai key hoặc nhầm loại key.
  - `423` (plain text `"Your request is limited"`, **phải kiểm tra status trước khi parse JSON**): hết hạn mức ngày Trial, API chưa bật trong Console, hoặc dùng nhầm Tilemap key cho Services API.
  - `429`: vượt tốc độ request/phút → giảm tần suất + cooldown/backoff.
- Quy đổi transaction chính thức:
  - Autocomplete / Geocode / Reverse / Place v4: **`1` request = `1` transaction**.
  - Route v4: **`Math.floor(pointCount / 5) + 1`** (`2–4` điểm = `1` tx; `5` điểm = `2` tx).
- Gói Trial miễn phí: **60.000 transaction / 1 tháng**, giới hạn theo ngày: Autocomplete không giới hạn ngày; Geocode/Reverse/Place `500` request/ngày; Routing **`250` transaction/ngày** (tài liệu tổng quát cũng ghi `500`/ngày cho một số API; GarMap đặt trần an toàn `VIETMAP_DAILY_ROUTE_CAP=240` tx/ngày).

## 2. Chi phí transaction ước tính theo thao tác trong GarMap

| Thao tác người dùng | API gọi (khi có `VIETMAP_API_KEY`) | Ước tính transaction |
|---|---|---|
| Xem trước rồi gửi cùng tuyến (2–4 điểm) | Route v4 (lần 2 **hit cache 15 phút**) | **`1` tx** (lần gửi `0` tx) |
| Gửi tuyến có 3 điểm dừng (5 điểm tổng) | Route v4 | **`2` tx** |
| Đổi `Xe máy` ↔ `Ô tô` | Route v4 (cache riêng theo phương tiện) | **`1` tx / phương tiện mới** |
| Đổi sang `Đi bộ` | **Không gọi Vietmap** → tự dùng Valhalla | **`0` tx** |
| Reroute do lệch đường (bị chống lặp `15 s` / `< 35 m`) | Route v4 (dedup → `0` tx nếu lặp sát nhau) | **`1` tx / lần lệch thật** |
| Tìm địa điểm (`/api/geocode`) | `autocomplete/v4` + tối đa `3` × `place/v4` (cache `ref_id` 7 ngày, query 30 phút) | **`1–4` tx / từ khóa mới** |

## 3. So sánh Valhalla OSM vs Vietmap Route v4

| Tiêu chí | Valhalla OSM (đang chạy live) | Vietmap Route v4 (đã tích hợp code, chờ key thật) |
|---|---|---|
| Xe máy / Ô tô | Có (`motorcycle`, `auto`) | Có (`motorcycle`, `car`) — **chưa thử live Hà Nội** |
| Đi bộ | Có (`pedestrian`) | Không tài liệu hóa trong Route v4 → tự quay về Valhalla |
| Chỉ dẫn rẽ tiếng Việt & tên đường | Có (`vi-VN`, dữ liệu OSM) | Có (`instructions[].text`, `street_name`, `sign`) — **chưa đối chiếu mã `sign` thực tế tại Hà Nội** |
| Quãng đường & thời gian | Dữ liệu OSM, không giao thông trực tiếp | **Chưa đo thực tế** (cần test sau khi điền `VIETMAP_API_KEY`) |
| Giới hạn tốc độ & camera phạt nguội | OSM cục bộ (`44` camera tốc độ, `0` đèn đỏ cả nước) | **Chưa được tài liệu hóa trong Route v4** → GarMap đặt `capabilities: { speedLimits: false, speedCameras: false }` và **không hứa** cho tới khi có phản hồi API thật chứng minh |
| Dự phòng khi lỗi | — | Tự quay về Valhalla/Photon khi thiếu key, `401`, `423`, `429`, vượt cap ngày hoặc lỗi mạng |

## 4. Hướng dẫn kích hoạt `VIETMAP_API_KEY` (người dùng tự điền)

1. Mở **Vietmap API Console** → copy **Services key** (*không* dùng Tilemap key cho backend).
2. Bật các API cần dùng: **Routing v4**, **Autocomplete v4**, **Place v4** (Search v4 nếu dùng).
3. Vào **nền tảng deploy của bạn → Environment Variables**, thêm:
   - `VIETMAP_API_KEY` = *(Services key của bạn)* — chọn **Production** (và Preview nếu muốn).
   - *(Tùy chọn)* `VIETMAP_DAILY_ROUTE_CAP` = `240` (mặc định).
4. Redeploy backend (hoặc gọi `/api/health` xác nhận `routing.vietmapConfigured: true`, `routing.vietmapStatus: "ready"`).
5. **Tilemap key (nếu sau này cần bản đồ nền Vietmap trên Web Planner):** hiện GarMap vẫn dùng **OpenFreeMap** (0 chi phí); nếu bật Tilemap key phía client, bắt buộc giới hạn HTTP Referrer domain backend của bạn trong Vietmap Console.

## 5. Lưu ý chi phí & bảo mật

- **Không** đưa `VIETMAP_API_KEY` vào git, chat, Web Planner JS, hay Watch App. Mọi lỗi và log backend đều qua `redactSecret()`.
- Gói Trial hết hạn sau 1 tháng hoặc hết quota ngày sẽ trả `423` (GarMap tự chuyển về Valhalla/Photon và cooldown 30 phút). **Cảnh báo:** không bật thanh toán tự động/nâng gói Standard nếu bạn chỉ muốn dùng miễn phí; theo dõi quota trong Vietmap API Console.
