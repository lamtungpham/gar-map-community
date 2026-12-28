# Dữ liệu cảnh báo giao thông

© [OpenStreetMap contributors](https://www.openstreetmap.org/copyright). Tệp `vietnam-traffic.json` là dữ liệu trích xuất được phân phối theo [Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/). Nguồn là [Geofabrik Việt Nam](https://download.geofabrik.de/asia/vietnam/), với thời điểm dữ liệu ghi trong trường `updatedAt` của tệp. Bản trích xuất chỉ có dữ liệu OSM công khai về đường và cảnh báo.

Nếu tệp trong bản bạn tải về chỉ là placeholder rỗng với `updatedAt: null` và `points`/`ways` trống, đó chưa phải dữ liệu thật: backend vẫn chạy nhưng không có cảnh báo giao thông. Hãy tạo dữ liệu thật bằng lệnh dưới đây trước khi deploy.

Để cập nhật, tải PBF Việt Nam từ Geofabrik vào thư mục tạm và chạy lệnh dưới đây tại gốc repo. Script dùng pyosmium. Sau khi cập nhật, kiểm tra thay đổi và chạy test planner trước khi deploy. Backend đọc bản trích xuất tại chỗ.

```sh
uv run --with osmium python scripts/extract_traffic_osm.py /tmp/vietnam-latest.osm.pbf planner/osm/vietnam-traffic.json
npm --prefix planner test
```

- `points` lưu loại, ID OSM (số âm cho quan hệ enforcement), vĩ độ/kinh độ E5, tốc độ, hướng áp dụng, độ tin cậy và tọa độ hai điểm quan hệ nếu có.
- `ways` lưu giới hạn km/h theo chiều thuận/ngược, ID way và hình học E5. Script chỉ lấy tốc độ dạng số, bỏ qua điều kiện thời gian/làn chưa xử lý.
- Gói tuyến chứa duy nhất kết quả khớp gần tuyến. API xem trước trả ID nguồn để người dùng đối chiếu trực tiếp trên OSM. Bản trích xuất có thể thiếu hoặc cũ tại Việt Nam.
