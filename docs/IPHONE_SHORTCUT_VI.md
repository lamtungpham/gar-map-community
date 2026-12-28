# Hướng dẫn cài phím tắt iPhone “Gửi tới GarMap”

Tài liệu này hướng dẫn luồng ít phiền nhất: **chỉ dùng Connect IQ khi cài hoặc cập nhật app GarMap Community**, còn hằng ngày đổi tuyến **không cần mở Connect IQ** hay nhập mã tuyến 6 ký tự nữa.

> **Thiết lập 1 lần duy nhất (hỗ trợ `0.4.1+`, khuyến nghị `0.5.2`):**
> 1. Cài/cập nhật **GarMap Community** xuống Forerunner 255 qua ứng dụng **Connect IQ** trên iPhone *(chỉ cần bước này khi cài mới hoặc có bản cập nhật)*.
> 2. Mở **GarMap Community** trên đồng hồ → giữ **UP** → xác nhận tiêu đề **`Cài đặt v0.5.2`** *(hoặc `v0.5.1` / `v0.5.0` / `v0.4.9` / `v0.4.8` / `v0.4.7` / `v0.4.2` / `v0.4.1`; bản `0.3.0` chưa có ghép nối/hộp thư)*.
> 3. Vào **Ghép nối** → bấm **START** lấy **mã ghép nối 6 ký tự** *(dùng 1 lần, hiệu lực 10 phút — khác với mã tuyến dự phòng)*.
> 4. Nhập mã ghép nối vào `https://garmap.example.com`. Web sẽ tự nhớ đồng hồ trên trình duyệt đó (qua `localStorage`, có thể đặt biệt danh an toàn như `FR255 của tôi`) và hiện **token phím tắt** **1 lần duy nhất** để bạn sao chép.
> 5. **Cài phím tắt 1 chạm** bằng file đã ký Apple ở mục ngay dưới đây (không cần tự lắp từng bước nữa).
>
> **Hằng ngày (0 lần mở Connect IQ):**
> - **Từ Google Maps:** Chia sẻ hành trình → chọn **Gửi tới GarMap** → mở **GarMap Community** trên đồng hồ để tự nhận tuyến mới.
> - **Từ Web Planner:** Mở `https://garmap.example.com` *(tự nhớ đồng hồ đã ghép)* → đổi điểm đến hoặc dán liên kết Google Maps → bấm **Gửi tới `<tên đồng hồ>`** → mở **GarMap Community** trên đồng hồ.
> - **Khi đang dẫn đường mà có tuyến mới:** đồng hồ **không** tự ghi đè tuyến đang chạy; nó chỉ báo chờ để bạn dừng lại rồi bấm **Giữ UP → Nhận tuyến** (hoặc mở lại app sau khi dừng).

---

## Tự tạo file `.shortcut` cho backend của bạn

Snapshot cộng đồng không kèm file `.shortcut` dựng sẵn. Dùng [scripts/build_iphone_shortcut.py](../scripts/build_iphone_shortcut.py) trên máy của bạn để tạo phím tắt với domain backend, nhãn đồng hồ và token của chính bạn, rồi ký hoặc cài theo cách iOS của bạn cho phép:

- **Tự host file phím tắt:** chỉ host file bạn tự tạo cho backend của bạn, không dùng file chứa token của người khác.
- **Hoặc gửi từ máy tính qua AirDrop:** gửi file `.shortcut` bạn tự tạo sang iPhone.

> **Giới hạn về liên kết iCloud Shortcuts:** Apple không cung cấp CLI hay API để tạo liên kết `icloud.com/shortcuts/...` trực tiếp từ kho mã nguồn (chỉ ứng dụng **Phím tắt** trên giao diện macOS/iOS mới tạo được liên kết iCloud cá nhân). Vì vậy, file `.shortcut` **đã ký Apple `--mode anyone`** là phương án cài một chạm chuẩn nhất trực tiếp từ repo/web. *(File `.shortcut` chưa ký không được iOS hiện đại cho nhập trực tiếp.)*

### Các bước cài trên iPhone (chỉ mất ~20 giây)

1. Mở file vừa tải (Safari → **Tải về** → chạm file `Send to GarMap.shortcut` / hoặc chạm thông báo AirDrop) → iPhone tự mở ứng dụng **Phím tắt**. *(Tên file tải về cố ý dùng ASCII `Send to GarMap.shortcut` vì font đậm tiêu đề thông báo trên Forerunner 255 thiếu dấu `ử`/`ớ`, dễ hiện `Gu?i to?i GarMap`.)*
2. Chạm **Thiết lập phím tắt (Set Up Shortcut)**. Màn hình hỏi đúng **2 thông tin duy nhất**:
   - **Header khóa gửi:** bấm **Sao chép khóa gửi phím tắt** trên web rồi **dán thẳng vào đây** *(không cần gõ tay `Bearer `, có hoặc không có chữ `Bearer ` backend đều chấp nhận)*.
   - **Đồng hồ:** nhập nhãn đồng hồ hiển thị trên Web Planner (mặc định **`FR255-XXXX`**).
3. Chạm **Thêm phím tắt (Add Shortcut)**.
4. Lần đầu chạy từ Google Maps → **Chia sẻ → Gửi tới GarMap**, iPhone sẽ hỏi quyền:
   - Cho phép kết nối **`garmap.example.com`** → **Luôn cho phép (Always Allow)**.
   - Cho phép **Vị trí (Location)** với độ chính xác cao → **Cho phép khi dùng ứng dụng**.

### Đổi khóa gửi hoặc nhãn đồng hồ sau này (chỉ sửa 1 chỗ)

Mở ứng dụng **Phím tắt** → bấm dấu **`…`** trên **Gửi tới GarMap**:
- **Đổi token sau khi bấm “Đổi khóa gửi” trên web:** sửa duy nhất ô **Văn bản** ở **dòng đầu tiên** (`DÁN_TOKEN_CỦA_BẠN` → biến **`Header khóa gửi`**). Biến này được gắn `Bearer ` tự động và dùng chung cho cả **3** tác vụ HTTP (`GET` trạng thái đầu, `POST` gửi tuyến, `GET` trong vòng lặp 6 × 5 giây).
- **Đổi nhãn đồng hồ:** sửa duy nhất ô **Văn bản** ở **dòng thứ 3** (`FR255-XXXX` → biến **`Đồng hồ`**).

### Luồng hoạt động bên trong file `.shortcut`

1. Trích xuất URL đầu tiên từ **Đầu vào phím tắt** (hỗ trợ cả `URL` và `Văn bản` nếu Google Maps gửi kèm mô tả); thiếu URL thì báo và dừng.
2. `GET https://garmap.example.com/api/inbox/status` với `Authorization` = **`Header khóa gửi`**.
3. Kiểm tra **`paired`** (kiểu **Boolean** **`là Đúng`**) → nhánh **Ngược lại (`Otherwise`)** cảnh báo **`GarMap chưa ghép nối`** (kèm `message` từ máy chủ, không chứa token) và dừng. *(Trên iOS 26, điều kiện Boolean dùng nhánh **là Đúng → Ngược lại** hoạt động tin cậy hơn so sánh `= 0`.)*
4. Kiểm tra **`watchLabel`** không khớp biến **`Đồng hồ`** → cảnh báo sai đồng hồ và dừng.
5. Thông báo **`Đang gửi tới GarMap...`** → lấy **Vị trí hiện tại** (Độ chính xác: **Tốt nhất**).
6. `POST https://garmap.example.com/api/inbox/send` với `Authorization` = **`Header khóa gửi`**, `Content-Type: application/json`, body JSON gồm `expectedWatchLabel`, `googleMapsUrl`, `vehicleMode: "motorcycle"`, `currentLocation: { lat, lon }`. *(Vì Google Maps iOS khi chia sẻ tuyến Xe máy Việt Nam vẫn xuất cờ `dirflg=df`, phím tắt đặt mặc định **`motorcycle`**; khi đi Ô tô/Đi bộ hãy đổi trong Web Planner hoặc trên đồng hồ **Giữ UP → Phương tiện**.)*
7. Kiểm tra **`ok`** (kiểu **Boolean** **`là Đúng`** → nhánh **Ngược lại** hiện `message` từ máy chủ và dừng) và **`state`** khác **`pending`** → hiện `message` từ máy chủ và dừng.
8. Hiện thông báo thành công từ `message`, giữ **`version`** vào **`Lần gửi`**.
9. Lặp **6 lần**, mỗi lần **chờ 5 giây** rồi `GET https://garmap.example.com/api/inbox/status` (`Authorization` = **`Header khóa gửi`**). Khi `inbox.version` khớp **`Lần gửi`** và `inbox.state` **`là received`** → hiện **`Đồng hồ đã nhận tuyến GarMap`** và dừng.

> **Lưu ý an toàn:** Không dùng mã 6 ký tự cố định làm mật khẩu. Token phím tắt là chuỗi CSPRNG dài, server chỉ lưu bản băm `SHA-256`; không dán token thật vào ảnh chụp màn hình hoặc kho mã nguồn. Nếu nghi lộ token, vào `https://garmap.example.com` bấm **Quản lý kết nối → Đổi khóa gửi**. Nếu đổi trình duyệt, xóa dữ liệu trình duyệt hoặc đổi điện thoại, hãy ghép nối lại.

---

## Hợp đồng JSON chuẩn của `GET /api/inbox/status`

Toàn bộ trường dùng **một kiểu duy nhất, một vị trí duy nhất** (được khóa bằng unit test backend trên cả `FileRouteStore` và `RedisRouteStore`):

| Trường | Kiểu JSON | Giá trị khi đã ghép (HTTP `200`) | Giá trị khi chưa ghép / khóa sai (HTTP `401`) |
|---|---|---|---|
| `paired` | **Boolean** | **`true`** *(trong iOS Shortcuts: đặt kiểu **Boolean**, chọn **`là Đúng`** / **`là Không`**)* | **`false`** |
| `watchLabel` | Văn bản | Nhãn đồng hồ, ví dụ `"FR255-XXXX"` | `""` |
| `pending` | **Boolean** | `true` nếu có tuyến chưa nhận, `false` nếu trống/đã nhận | `false` |
| `state` | Văn bản | `"empty"`, `"pending"`, hoặc `"received"` | `"unpaired"` |
| `inbox` | Từ điển / `null` | `null` khi trống; ngược lại có `inbox.version` (Số), `inbox.state` (`"pending"` / `"received"` / `"expired"`), `inbox.acked` (Boolean) | `null` |
| `message` | Văn bản | *(không có khi `200`)* | Lý do lỗi tiếng Việt rõ ràng để hiển thị |

> **Lưu ý:** Phản hồi `POST /api/inbox/send` cũng trả `ok` kiểu **Boolean** (`true` / `false`), `state: "pending"`, `version` (Số) và `message` (Văn bản).

---

## Gỡ lỗi an toàn trên iPhone (không lộ khóa gửi)

1. Ngay sau tác vụ `GET https://garmap.example.com/api/inbox/status`, tạm thêm tác vụ **Hiển thị cảnh báo (Show Alert)** và đưa biến **`Trạng thái`** vào nội dung.
   - Phản hồi JSON của máy chủ **không bao giờ chứa `token`**, nên bạn có thể tự đọc trực tiếp để kiểm tra:
     - Thấy `"paired": true` và `"watchLabel": "FR255-XXXX"` → khóa gửi **đúng**. Nếu phím tắt vẫn báo chưa ghép, kiểm tra điều kiện `Nếu` phải là **Boolean** (`là Đúng` / `là Không`), **không** so với `1` hay văn bản `"true"` (trên iOS tiếng Việt Boolean đổi sang Văn bản có thể thành `"Có"` / `"Không"`).
     - Thấy `"paired": false` và `"error": "sender_unauthorized"` → khóa gửi trong biến **`Header khóa gửi`** bị sai, thừa/thiếu chữ `Bearer `, có dấu xuống dòng thừa, hoặc vẫn còn khóa cũ sau khi bấm **Đổi khóa gửi**.
2. Kiểm tra xong, **xóa tác vụ Hiển thị cảnh báo** để luồng chạy mượt.
3. **Không** gửi khóa gửi (token) qua chat và **không** chụp ảnh màn hình tác vụ có hiện dòng `Bearer ...`.

---

## Khi Google Maps dùng nhãn Nhà riêng hoặc Vị trí của bạn

GarMap ưu tiên tọa độ điểm đi có sẵn trong liên kết. Với nhãn như **Nhà riêng**, **Cơ quan** hoặc **Your location**, GarMap dùng vị trí mà phím tắt gửi trong `currentLocation`. Hãy cấp quyền Vị trí cho tác vụ **Lấy vị trí hiện tại** trên iPhone.

Nếu nhận thông báo **Chưa xác định được điểm đi**, hãy dán liên kết vào [GarMap](https://garmap.example.com) và chạm bản đồ để chọn điểm đi. Bạn cũng có thể chia sẻ lại từ Google Maps với điểm đi là **Vị trí hiện tại** sau khi cấp quyền. Phản hồi HTTP `422` chứa hướng dẫn trong trường `message`.

## Cách xử lý khi địa chỉ số nhà trong ngõ bị báo cần xác nhận

Từ **0.4.1**, nếu liên kết Google Maps chỉ chứa tên/số nhà (không có tọa độ nhúng) và dữ liệu OpenStreetMap chỉ tìm thấy **địa điểm gần đúng** hoặc **POI khác nhãn gốc** (ví dụ trường học gần đó), phím tắt iPhone sẽ **không tự đoán bừa** mà trả lỗi rõ ràng yêu cầu bạn mở `https://garmap.example.com`, dán liên kết để xem danh sách ứng viên hoặc chạm bản đồ chọn đúng vị trí rồi bấm **Gửi vào hộp thư đồng hồ**.

> **Lưu ý về độ khác biệt tuyến:** GarMap tính lại tuyến theo phương tiện đã chọn (và tự định tuyến lại khi đi sai đường) bằng **OpenStreetMap & Valhalla**, không dùng Google Routes API, nên một số đoạn có thể khác tuyến hiển thị trên Google Maps.

## Kiểm tra trước khi đi

Xem các trường `originSource`, `vehicleMode` và `version` trong phản hồi thành công. `shortcut_current_location` là vị trí iPhone vừa lấy, `embedded` là tọa độ trong liên kết. Nếu nguồn khác dự kiến, hãy chọn lại trên web. Không chia sẻ ảnh chứa token hoặc tọa độ.

HTTP `401` cần cập nhật khóa trong **`Header khóa gửi`** từ trình duyệt đã ghép. HTTP `422` cần kiểm tra vị trí, thứ tự lat/lon, địa chỉ và phương tiện. Không coi tuyến còn trên máy là lần gửi mới khi chưa nhận phản hồi thành công. Khi đổi phương tiện hoặc dùng tuyến tạo trước bản sửa chỉ dẫn `0.4.5`, hãy gửi lại.

## Chọn phương tiện khi chia sẻ

Đồng hồ chốt cho lần nhận tới → phím tắt gửi `vehicleMode` → phương tiện trong URL Google Maps → lựa chọn đã lưu → xe máy.

- **Mặc định (file `.shortcut`):** gửi **`vehicleMode: "motorcycle"`** vì Google Maps iOS (`26.50.1`, vùng `VN`) xuất cờ `dirflg=df` ngay cả khi đang chọn tab **Xe mô tô hai bánh**.
- **Khi cần đi Ô tô / Đi bộ:** đổi ngay trên đồng hồ (**Giữ UP → Phương tiện → Ô tô / Đi bộ → START**), hoặc gửi từ Web Planner (`https://garmap.example.com`), hoặc nhân bản phím tắt rồi sửa giá trị `vehicleMode` thành `auto` / `pedestrian`.
- **Hoặc chọn ngay trên đồng hồ:** khi đã dừng an toàn, giữ **UP** → **Phương tiện** → **START** → chọn **Xe máy**, **Ô tô** hoặc **Đi bộ** → **START**. **BACK** hủy.
