# Read Aloud Lite: đọc to bằng giọng neural on-device

**Read Aloud Lite** là extension Chrome (Manifest V3) đọc to đoạn văn bản bạn bôi đen.
Engine mặc định là **Piper (VITS) chạy on-device bằng WebAssembly** - tự nhiên hơn giọng hệ điều
hành trên máy thử, offline, và không gửi văn bản lên bất kỳ máy chủ nào (một số máy đã có giọng
neural của hệ điều hành cũng rất tốt; extension luôn cho chọn dùng giọng đó).

> Vì sao chọn Piper, vì sao tech notes `vieneu` trong spec không áp dụng được cho repo này,
> và các đánh đổi về dung lượng/độ trễ: xem [`docs/why-piper.html`](docs/why-piper.html).

## Tính năng

- **Giọng neural tiếng Việt on-device** (`vi_VN-vais1000-medium`, 22 kHz, đủ thanh điệu). Đây là
  giọng duy nhất được đóng gói: bản `vi_VN-vivos-x_low` (28 MB) bị loại vì bảng âm vị không có
  thanh điệu tiếng Việt (xem `docs/why-piper.html`).
- **Đọc ngay khi bấm**: câu đầu tiên được cắt ngắn và phát ngay khi tổng hợp xong; phần còn lại
  được tổng hợp trước tối đa 2 câu, nối tiếp (một hàng đợi, không phải suy luận song song) và phát
  nối tiếp trong lúc đang đọc.
- **Nạp sẵn khi cần**: engine được nạp khi mở trình duyệt, khi đổi giọng/chế độ, và khi bạn bôi
  đen văn bản. Chrome tự đóng audio host ~30 giây sau khi hết tiếng, nên model bị gỡ khỏi RAM lúc
  đó (không tải lại - vẫn nằm trong OPFS); lần chọn kế tiếp nạp lại, đo được ~1,5 giây trên máy thử.
- **Chế độ Tự động**: click đầu tiên sau khoảng 30 giây im lặng có thể đọc ngay bằng giọng hệ
  điều hành trong lúc Piper nạp lại; click sau dùng Piper. Chế độ Neural thì luôn chờ Piper.
- **Offline & riêng tư**: văn bản không rời khỏi máy. Chỉ model được tải một lần từ
  Hugging Face (hoặc dùng nút "Tải giọng" trong popup).
- **Không treo trang**: toàn bộ phần nặng (WASM, AudioContext) chạy trong offscreen document
  và Web Worker; content script chỉ vẽ nút Đọc/Dừng.
- **Dừng tức thì**, đổi tốc độ 0,5x-2x (đổi cả trường độ, không méo tiếng).

## Cài đặt

1. Mở `chrome://extensions/`, bật **Developer mode**.
2. **Load unpacked** → chọn thư mục chứa repo này.
3. Bấm icon extension → chọn giọng neural → **Tải giọng** (một lần, ~63 MB).
4. Bôi đen văn bản trên bất kỳ trang nào → bấm **🔊 Đọc**.

Chrome cần bản 116+ (offscreen document + `runtime.getContexts`).

## Cách dùng

- Bôi đen văn bản → nút **🔊 Đọc** hiện gần con trỏ.
- Nút **⏹ Dừng đọc** ở góc dưới phải; `Esc` cũng dừng.
- Popup cho phép chọn: cách đọc (Tự động / Neural / Giọng hệ điều hành), giọng neural,
  giọng hệ điều hành dự phòng, tốc độ, bật/tắt extension.
- Trạng thái model (chưa tải / đang tải % / sẵn sàng) hiển thị ngay trong popup.

## Kiến trúc

```
content.js            UI trong trang: nút Đọc/Dừng, toast. Không tổng hợp, không MutationObserver.
background.js         Service worker: vòng đời offscreen document + router tin nhắn.
offscreen.html/.js    Audio host: AudioContext, hàng đợi phát, giọng hệ điều hành.
lib/piper/worker.js   Web Worker: giữ engine, xử lý hàng đợi tổng hợp, huỷ theo utterance.
lib/piper/engine.js   Piper VITS: espeak-ng WASM -> âm vị -> ONNX Runtime Web.
lib/piper/phonemes.js Ánh xạ âm vị -> id theo bảng của từng giọng (có kiểm thử).
lib/piper/cache.js    Lưu model vào OPFS (tải một lần).
lib/constants.js      Hằng số dùng chung: mục tiêu/loại tin nhắn, danh sách giọng, giới hạn chunk.
lib/text.js           Cắt câu/clause để phát sớm (có kiểm thử).
lib/playback.js       Hàng đợi phát gapless (có kiểm thử).
tests/                Kiểm thử tĩnh: chunking, hàng đợi phát, âm vị, manifest/MV3.
docs/                 why-piper.html: lý do chọn Piper và các đánh đổi.
vendor/               ONNX Runtime Web + piper_phonemize (WASM) - xem vendor/THIRD_PARTY.md.
```

Không có bước build: extension nạp trực tiếp từ repo, các module là ES modules gốc.

## Phát triển

```bash
npm.cmd test    # = node --test "tests/**/*.test.js"
```

Yêu cầu Node >= 22 (tester dùng `node --test` với glob).

- Trên Windows, PowerShell có thể chặn `npm.ps1` (execution policy). Khi đó dùng
  `npm.cmd test`, hoặc gọi thẳng `node --test "tests/**/*.test.js"`. Không cần cài gói nào.
- Không có bundler. `vendor/` chứa mã WASM đã kiểm tra; model không nằm trong repo.
- `manifest.json` bật `cross_origin_embedder_policy`/`cross_origin_opener_policy` để
  ONNX Runtime dùng SharedArrayBuffer và chạy đa luồng; nếu thiếu, engine tự lùi về 1 luồng.
- CSP `script-src 'self' 'wasm-unsafe-eval'` là bắt buộc cho WebAssembly trong MV3.

## Quyền riêng tư

Không thu thập dữ liệu, không analytics. Văn bản được xử lý cục bộ. Kết nối mạng duy nhất
là tải model giọng đọc (một lần) từ Hugging Face khi bạn bấm "Tải giọng" hoặc chọn chế độ
Neural.

## Giấy phép

Mã nguồn: Apache-2.0 (xem `LICENSE`). Thành phần bên thứ ba: xem `vendor/THIRD_PARTY.md`
(ONNX Runtime MIT, Piper MIT, espeak-ng GPL-3.0).
