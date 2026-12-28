# GarMap Community

GarMap Community là dự án độc lập, mã nguồn mở theo giấy phép MIT, đưa dẫn đường xe máy, ô tô và đi bộ lên **Garmin Forerunner 255 thường** (màn tròn 260 × 260, MIP, không cảm ứng, 5 nút). Dự án không phải sản phẩm chính thức của Garmin và hiện chỉ đóng gói cho Forerunner 255 thường, chưa hứa hỗ trợ 255S, 255 Music hay các mẫu Garmin khác.

![GarMap giao diện Sáng](docs/screenshots/ui52/raster_day_260x260.png)
![GarMap giao diện Tối](docs/screenshots/ui52/raster_night_260x260.png)

## Kiến trúc

GarMap gồm Connect IQ Watch App, Web Planner và backend. Người dùng chọn hành trình trong Google Maps rồi ấn **Gửi tới GarMap** qua phím tắt iPhone, hoặc điền điểm đi, điểm đến, điểm dừng trong Web Planner rồi ấn **Gửi tới đồng hồ**. Hai cách dùng chung backend, cùng hộp thư của đồng hồ đã ghép nối và cùng kết quả trên đồng hồ. Mở GarMap trên đồng hồ để nhận tuyến mới nhất, bấm **START** để dẫn đường.

Backend tính lại tuyến từ điểm đi, điểm đến và điểm dừng, vì liên kết Google Maps thường không chứa toàn bộ hình học tuyến, giao thông trực tiếp hay tuyến thay thế. Tuyến GarMap có thể khác tuyến Google Maps hiển thị.

Vietmap API là tùy chọn cho định tuyến xe máy, ô tô và tìm kiếm địa điểm tại Việt Nam. Người vận hành phải tự đăng ký tài khoản, tự lấy key và tự chịu hạn mức, điều khoản của Vietmap. Khi thiếu key, lỗi hoặc hết quota, backend tự quay về Valhalla và Photon. Đi bộ dùng Valhalla. Bản đồ đường phố, hồ và công viên lấy từ OpenStreetMap, OpenFreeMap. Camera và giới hạn tốc độ dựa dữ liệu OpenStreetMap còn thưa tại Việt Nam, không hứa đầy đủ và không thay biển báo, luật giao thông tại chỗ.

## Chạy backend local

Yêu cầu Node.js 22 trở lên.

```sh
cd planner
npm install
npm test
npm start
```

Mặc định server local nghe tại `127.0.0.1:8787`. Sao chép `.env.example` ở gốc repo thành `.env` cho môi trường local của bạn nếu cần cấu hình thêm, tuyệt đối không commit `.env`.

Biến môi trường chính:

- `VIETMAP_API_KEY`: Services key Vietmap, chỉ ở backend, không đưa xuống trình duyệt hay đồng hồ.
- `VIETMAP_TILE_KEY`: Tilemap key tùy chọn, phải giới hạn domain backend của bạn trong Vietmap Console.
- `VIETMAP_DAILY_ROUTE_CAP`, `VIETMAP_TILE_DAILY_CAP`: trần tự đặt mỗi ngày.
- `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` hoặc `KV_REST_API_URL`, `KV_REST_API_TOKEN`: Redis cho deploy serverless. Local có thể dùng file store theo cấu hình hiện có.
- `GARMAP_TILE_SECRET`: secret ký tile nội bộ, tự sinh chuỗi ngẫu nhiên dài.
- `GARMAP_ENV_PREFIX`: tiền tố namespace dữ liệu cho môi trường của bạn.
- `DEV_FAULT_TOKEN`: chỉ dùng kiểm thử lỗi ở môi trường không phải production, để trống khi không cần.

## Tự deploy backend

Deploy thư mục `planner/` lên nền tảng Node hoặc serverless tương thích, cấu hình biến môi trường ở trên, gắn Redis nếu chạy serverless, rồi đặt domain HTTPS của bạn, ví dụ `https://garmap.example.com`. Cập nhật `backendUrl` trong `resources/settings/properties.xml` thành domain của bạn trước khi build Watch App. Cập nhật trang `planner/public/privacy.html` bằng tên người vận hành, email liên hệ và domain thật của bạn trước khi công khai dịch vụ.

Không dùng domain, email, UUID, khóa ký hay token của người khác. Mỗi bản fork nên tự tạo cấu hình, khóa và chính sách quyền riêng tư riêng.

## Build Watch App

Cài Garmin Connect IQ SDK và gói thiết bị Forerunner 255. Tạo UUID riêng cho app của bạn và thay placeholder `00000000-0000-4000-8000-000000000000` trong `manifest.xml`. Tạo khóa ký Connect IQ riêng, giữ ngoài repo, không commit khóa ký, file `.prg` hay `.iq` đã ký bằng khóa cá nhân nếu bạn không chủ đích phát hành bản build đó.

Script `scripts/build_fr255.sh` và `scripts/run_sim.sh` là điểm bắt đầu cho build simulator và đóng gói Forerunner 255. Kiểm tra đường dẫn SDK, khóa ký và backend URL trên máy của bạn trước khi chạy. Cài bản build qua Connect IQ beta, sideload hoặc kênh phát hành của chính bạn.

Lưu ý snapshot đầu: hãy kiểm tra hai phần dữ liệu nhị phân và dữ liệu lớn trong bản bạn tải về. Thứ nhất, các tệp PNG gồm `resources/drawables/launcher_icon.png`, `resources/fonts/vi_map_11_0.png`, `resources/fonts/vi_ui_15_0.png` và ảnh trong `docs/screenshots/ui51/`, `docs/screenshots/ui52/` có thể chưa kèm trong commit đầu tiên; build Watch App cần launcher icon và hai atlas font PNG, hoặc tạo lại atlas bằng `scripts/gen_vi_fonts.py` từ Be Vietnam Pro SemiBold theo giấy phép OFL, trước khi build. Thứ hai, nếu `planner/osm/vietnam-traffic.json` chỉ là placeholder rỗng với `updatedAt: null`, backend vẫn chạy và test vẫn qua nhưng chưa có cảnh báo camera hay giới hạn tốc độ; tạo dữ liệu thật theo [planner/osm/README.md](planner/osm/README.md) trước khi deploy.

## Ghép nối và phím tắt iPhone

Mở GarMap trên đồng hồ, vào **Ghép nối**, tạo mã một lần, nhập mã vào Web Planner của backend bạn tự deploy, sao chép token phím tắt chỉ hiển thị một lần và tạo phím tắt iPhone theo [docs/IPHONE_SHORTCUT_VI.md](docs/IPHONE_SHORTCUT_VI.md). Thay mọi `https://garmap.example.com` bằng domain backend của bạn và `FR255-XXXX` bằng nhãn đồng hồ của bạn. Không chia sẻ token, không chụp màn hình chứa token, nghi lộ thì cấp lại khóa gửi.

## Tài liệu

- [docs/FR255_047.md](docs/FR255_047.md): ghi chú kỹ thuật Forerunner 255 và giao diện.
- [docs/IPHONE_SHORTCUT_VI.md](docs/IPHONE_SHORTCUT_VI.md): phím tắt iPhone và hợp đồng hộp thư.
- [docs/VIETMAP_TRIAL_VI.md](docs/VIETMAP_TRIAL_VI.md): tích hợp Vietmap, quota và dự phòng.
- [planner/osm/README.md](planner/osm/README.md): nguồn dữ liệu cảnh báo OpenStreetMap.

## Giấy phép và dữ liệu

Mã nguồn GarMap Community theo [MIT License](LICENSE). Dữ liệu OpenStreetMap theo Open Database License, ghi nguồn © OpenStreetMap contributors. Font Be Vietnam Pro theo SIL Open Font License, xem `resources/fonts/BeVietnamPro-OFL.txt`. Vietmap, Valhalla, Photon, OpenFreeMap và các dịch vụ bên thứ ba có điều khoản, hạn mức riêng, người vận hành tự kiểm tra trước khi dùng thương mại hoặc công khai rộng.

## English summary

GarMap Community is an independent MIT-licensed navigation project for the Garmin Forerunner 255. It combines a Connect IQ watch app, a web route planner and a backend inbox so routes sent from Google Maps on iPhone or from the web planner arrive on the watch through one flow. Vietmap is optional and requires your own API key. OpenStreetMap data remains under ODbL. Bring your own backend domain, Redis, Garmin UUID and signing key.
