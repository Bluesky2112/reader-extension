# Read Aloud Lite: đọc to bằng VieNeu v3 Turbo (native host)

**Read Aloud Lite** là extension Chrome/Edge (Manifest V3) đọc to đoạn văn bản bạn bôi đen.
Giọng đọc mặc định là **VieNeu v3 Turbo** chạy cục bộ trong một **native messaging host**
Python trên máy: 25 giọng Việt (mặc định `Adam bựa`), 48 kHz, offline, không gửi văn bản
lên máy chủ. Nếu chưa cài host, extension tự đọc bằng giọng hệ điều hành và báo lý do.

> **Mới bắt đầu?** Hướng dẫn cài đặt từ số 0 đến câu đầu tiên: [`docs/setup.md`](docs/setup.md).
> Vì sao chọn kiến trúc này (kèm số đo và chi phí): [`docs/why-vieneu.md`](docs/why-vieneu.md).
> Thiết kế, protocol, registry, bảo mật: [`docs/native-host-packaging.md`](docs/native-host-packaging.md).
> Cài nhanh: [`docs/native-host.md`](docs/native-host.md) · Code host: [`host/README.md`](host/README.md).

## Tính năng

- **Giữ nguyên nút nổi khi bôi đen**: chọn văn bản → **🔊 Đọc**; khi đang đọc hiện thanh
  nổi gọn **⏸ Tạm dừng / ▶ Tiếp tục** và **⏹ Dừng**; `Esc` luôn dừng ngay. Nút nổi
  không phá vùng chọn hay cuộn trang (click vào thanh không làm mất selection).
- **Tạm dừng / Tiếp tục đúng vị trí**: xem mục
  [Điều khiển phát](#điều-khiển-phát-tạm-dừngtiếp-tụcđổi-tốc-độgiọng) bên dưới.
- **25 giọng VieNeu**: `Adam bựa` (mặc định), `Hải Đăng`, `Trúc Ly`, `Mai Anh`,
  `Thiện Minh`, … lấy từ `%APPDATA%\CVSS\voices\voices.json`; popup liệt kê đủ 25 giọng
  (ghi chú `offline`) và ghi nhớ lựa chọn.
- **Bấm là đọc, không treo trang**: extension chỉ gửi text; host Python nạp model **một lần**
  cho mỗi tiến trình và tổng hợp theo câu. Đo trên máy này: nạp model 1,8–1,9 s khi OS cache
  còn nóng (6,2 s lần đầu), âm đầu tiên **0,38 s** khi host đã ấm, 1,4–3,0 s nếu chính cú
  bấm phải trả giá nạp model; câu đã đọc lại ~5 ms (cache LRU).
- **Nạp sẵn khi mở trình duyệt** (bật/tắt trong popup): port native nằm trong service worker và
  host + model được warm ngay; chính port native giữ SW + host sống, còn offscreen document là
  dùng-rồi-bỏ. Đo thật trên Edge 159 (headed và headless): sau **35 s idle** Chrome đóng offscreen
  document (`offscreen=0`) nhưng host/model **vẫn sống** (không `stdin EOF`, không nạp lại); lần đọc
  kế tiếp có `first_frame` **0,66–0,91 s** (0,25–0,85 s ở các E2E run trước) thay vì 1,4–3,0 s.
  Tắt preload thì host nhận EOF ngay, không tự spawn lại, và lần đọc sau nạp nguội.
- **Ngắt nghỉ đúng dấu câu & đọc mượt**: host chèn khoảng lặng thật vào PCM — mặc định
  phẩy/mệnh đề 150 ms, kết câu 420 ms, hết đoạn 600 ms — và vẫn giữ nguyên dấu câu cho
  model. Popup có 3 slider chỉnh độ dài pause (phẩy 0–400 ms, kết câu 200–800 ms, xuống
  dòng 200–1000 ms) và checkbox **Đọc mượt** (`smoothComma`): gộp các mệnh đề ngắn ngăn bởi
  `, ; : — –` vào cùng một lần gọi model khi tổng ≤ 160 ký tự (giữ nguyên dấu câu; không
  gộp qua `. ! ? …` hay xuống dòng). Tùy chọn đi trong `options` của frame `speak`
  (`commaPauseMs`, `sentencePauseMs`, `newlinePauseMs`, `smoothComma`) và được host
  validate/clamp; thiếu field thì giữ mặc định nên tương thích ngược. Chi tiết:
  [Ngắt nghỉ & đọc mượt](#ngắt-nghỉ--đọc-mượt-tùy-chỉnh). *Lưu ý giới hạn VieNeu:*
  `10/2025` bị đọc thành "mười năm hai nghìn không trăm hai mươi lăm" — muốn đúng ngày
  tháng, viết "tháng 10 năm 2025" trong văn bản. Extension đã chuẩn hóa sẵn ngày/giờ/%/số
  thập phân trước khi gửi engine (xem mục
  [Chuẩn hóa tiếng Việt & từ điển phát âm](#chuẩn-hóa-tiếng-việt--từ-điển-phát-âm)).
- **Chuẩn hóa tiếng Việt & từ điển phát âm**: trước khi gửi engine, text được áp dụng **từ điển
  phát âm tùy chỉnh** (tên riêng/viết tắt) rồi **chuẩn hóa built-in** (ngày tháng, giờ, `%`, số
  thập phân) — cùng một điểm chung cho cả VieNeu (native) và giọng hệ điều hành. Bật/tắt trong
  popup; không ghi text/từ điển ra log, không gọi mạng/model.
- **Làm sạch văn bản trước khi đọc (TEXT2SPEAK-16)**: trước từ điển/chuẩn hóa, text được bỏ
  markdown, emoji, URL và email (giữ dấu câu, xuống dòng và số như `6,5`, `3.14%`, `2023`) và
  mở rộng một danh sách viết tắt tiếng Việt an toàn (`TP.HCM`, `VD`, `v.v.`…). Hai toggle
  *Làm sạch văn bản trước khi đọc* và *Mở rộng viết tắt tiếng Việt* lưu trong settings, mặc định
  bật; cùng áp dụng cho cả 2 engine, không đụng nội dung copy gốc của trang. Xem mục
  [Làm sạch văn bản trước khi đọc](#làm-sạch-văn-bản-trước-khi-đọc-text2speak-16).
- **Dự phòng giọng hệ điều hành**: host chưa cài, `MODEL_MISSING`/`VOICES_MISSING`/
  `LICENSE_REFUSED`, host chết giữa câu, hoặc nạp model quá lâu ⇒ đọc bằng `speechSynthesis`,
  có toast nêu lý do; watchdog 35 s không để UI treo.
- **Đọc toàn trang, highlight & nhớ vị trí theo URL**: popup thêm **Đọc trang này** — trích
  nội dung chính (bỏ menu/chân trang/quảng cáo/script), highlight đoạn đang đọc bằng CSS Custom
  Highlight API (fallback overlay fixed không phá layout), tự cuộn nhẹ theo và lưu vị trí theo
  URL trong `chrome.storage.local` để lần sau **Tiếp tục đọc từ đoạn đã dừng** hoặc **Đọc từ
  đầu**. Xem mục
  [Đọc toàn trang, highlight & nhớ vị trí theo URL](#đọc-toàn-trang-highlight--nhớ-vị-trí-theo-url-text2speak-15).
- **Đọc nhanh bằng chuột phải / phím tắt / clipboard**: menu chuột phải 5 mục (gồm **Tải audio
  (.wav)**) và phím tắt toàn cục `Alt+Shift+R` (đọc đoạn đang chọn), `Alt+Shift+P` (tạm
  dừng/tiếp tục), `Alt+Shift+S` (dừng đọc); đọc nội dung clipboard qua quyền `clipboardRead`.
  Xem mục [Phím tắt, menu chuột phải & đọc clipboard](#phím-tắt-menu-chuột-phải--đọc-clipboard).
- **Cache audio trên đĩa & pre-synthesize câu kế tiếp (TEXT2SPEAK-18)**: PCM từng câu được
  lưu theo hash trong `%LOCALAPPDATA%\ReadAloudLite\cache` (mặc định tối đa 256 MB, LRU) để
  đọc lại nhanh kể cả sau khi khởi động lại host; trong một yêu cầu nhiều câu, host tổng hợp
  trước câu kế tiếp song song lúc gửi/phát câu hiện tại. Popup có card **Cache audio** hiển
  thị dung lượng và nút **Xóa cache audio**. Xem mục
  [Cache audio trên đĩa & pre-synthesize câu kế tiếp](#cache-audio-trên-đĩa--pre-synthesize-câu-kế-tiếp-text2speak-18).
- **Tải audio WAV cho đoạn chọn / toàn trang (TEXT2SPEAK-19)**: menu chuột phải
  **Tải audio (.wav)** và nút popup **Tải WAV trang này** tổng hợp văn bản qua native host
  VieNeu thành một tệp WAV 48 kHz / 16-bit / mono, gửi theo khối sang offscreen dựng Blob URL
  rồi tải về máy (`read-aloud-YYYYMMDD-HHMMSS.wav`, tên an toàn không chứa văn bản). Chỉ dùng native host
  (giọng hệ điều hành không xuất được tệp); playback đang chạy bị dừng kèm thông báo trước khi
  xuất. Xem mục [Xuất audio WAV](#xuất-audio-wav-text2speak-19).
- **Offline & riêng tư**: không HTTP, không telemetry, không API key. Host chỉ đọc model/voices
  trên đĩa, ghi log `%LOCALAPPDATA%\ReadAloudLite\host.log` và cache audio trong
  `%LOCALAPPDATA%\ReadAloudLite\cache` (tên tệp là hash; không ghi nội dung văn bản vào log
  hay tên tệp).

## Điều khiển phát (Tạm dừng/Tiếp tục/đổi tốc độ/giọng)

- **Nút nổi gọn**: chọn văn bản → **🔊 Đọc**; khi đang đọc, thanh nổi ở góc dưới-phải gồm
  **⏸ Tạm dừng** (đổi thành **▶ Tiếp tục** khi đã dừng tạm) và **⏹ Dừng**. `Esc` luôn dừng
  ngay kể cả khi đang tạm dừng. Thanh nổi dùng `position: fixed` và chặn `mousedown`, nên
  không làm mất vùng chọn, không đổi vị trí cuộn của trang và được gắn lại nếu SPA xóa node.
- **Tạm dừng / Tiếp tục**:
  - *VieNeu (native)*: tạm dừng **suspend `AudioContext`** — đồng hồ audio và toàn bộ
    `AudioBufferSourceNode` trong hàng đợi đóng băng tại chỗ; tiếp tục **resume
    `AudioContext`** nên phát tiếp đúng điểm đã dừng, không đọc lại từ đầu. Frame host vẫn
    có thể được decode/xếp hàng trong lúc tạm dừng (hàng đợi vẫn đúng thứ tự `seq`).
  - *Giọng hệ điều hành (fallback)*: gọi `speechSynthesis.pause()` / `speechSynthesis.resume()`;
    utterance hiện tại tiếp tục đúng vị trí, không tạo utterance mới. Nếu câu kết thúc đúng
    lúc tạm dừng, hàng đợi chờ và chỉ đọc câu kế tiếp khi resume.
  - *Dừng*: dừng mọi source của `SpeechPlayer`, xóa hàng đợi/`inbox` frame, gửi `stop` cho
    host, `speechSynthesis.cancel()` (kèm `resume()` để không kẹt trạng thái paused) và đưa
    state machine về `idle`; callback muộn của utterance cũ bị bỏ qua.
- **Đổi tốc độ / giọng khi đang đọc** (popup ghi vào `chrome.storage.sync`; background gửi
  `tts/update` kèm snapshot settings tới offscreen; popup cũng đồng bộ lại slider/trạng thái
  khi storage đổi):
  - *VieNeu (native)*: **tốc độ** mới áp dụng cho **câu/frame kế tiếp được decode và xếp
    hàng** (`SpeechPlayer.push(..., active.rate)`); các chunk đã xếp lịch giữ tốc độ cũ (cố ý
    không reschedule để tránh hở/chồng tiếng trên timeline đã commit). **Giọng** không thể đổi
    giữa một job host đang stream (host nhận một `voice_id` cho cả yêu cầu `speak`), nên
    giọng mới có hiệu lực ở **lần đọc kế tiếp**.
  - *Giọng hệ điều hành*: tốc độ và giọng mới áp dụng cho **utterance/câu kế tiếp**; câu đang
    đọc không bị cắt hay đọc lại.
  - Không có lỗi/deadlock khi đổi nhiều lần hoặc đổi lúc đang tạm dừng: state machine giữ
    nguyên trạng thái paused/playing và lần đọc sau dùng settings mới nhất.
- **Đồng bộ trạng thái**: offscreen phát event `playback` (`idle`/`playing`/`paused`, engine,
  rate, giọng, `tabId`); content cập nhật nhãn nút nổi, popup hiển thị trạng thái
  Đang đọc/Tạm dừng/Chưa đọc và đồng bộ slider tốc độ. Watchdog 35 s không chạy khi tạm dừng.

## Ngắt nghỉ & đọc mượt (tùy chỉnh)

- **Popup → card *Ngắt nghỉ & đọc mượt (VieNeu)***: 3 slider lưu trong
  `chrome.storage.sync` (`commaPauseMs` 0–400 ms, mặc định **150**; `sentencePauseMs`
  200–800 ms, mặc định **420**; `newlinePauseMs` 200–1000 ms, mặc định **600**) và
  checkbox **Đọc mượt** (`smoothComma`, mặc định **tắt**). Mặc định giữ đúng hành vi cũ.
- **Protocol `speak` tương thích ngược**: offscreen gửi `options` (cùng tên field) trong
  `NATIVE_SPEAK`; background chuyển tiếp trong frame `speak`; `host.py` +
  `tts_engine.parse_options()` validate/clamp và áp dụng khi chia câu. Field thiếu hoặc
  sai kiểu ⇒ dùng mặc định (extension cũ vẫn đọc bình thường).
- **`smoothComma`**: các mệnh đề ngắn ngăn bởi `, ; : — –` được gộp vào **cùng một lần gọi
  model** khi tổng độ dài ≤ **160 ký tự**, giữ nguyên dấu câu thật cho ngữ điệu; **không**
  gộp qua `. ! ? …` hay xuống dòng. Câu ví dụ ngày/số: `Hôm nay 10/12/2025, lúc 14:30,
  nhiệt độ 6,5 độ.` (các dấu phẩy trong `6,5` không phải ranh giới vì không có khoảng
  trắng theo sau) được gộp thành một đoạn đọc liền mạch.
- **Hiệu lực**: thay đổi áp dụng từ **lần đọc kế tiếp** (job host đang chạy giữ options cũ).
  Slider bị clamp cả ở popup (`lib/constants.js`) lẫn host.
- **OS fallback**: giọng hệ điều hành (`speechSynthesis`) **không hỗ trợ** pause tùy chỉnh
  hay đọc mượt — các tùy chọn này chỉ áp dụng cho giọng VieNeu (native); popup ghi rõ điều đó.

## Chuẩn hóa tiếng Việt & từ điển phát âm

- **Điểm áp dụng chung**: `offscreen.js` gọi `prepareSpeechText()` trong `lib/speech-rules.js`
  ngay sau khi nhận `tts/speak` (message mang snapshot settings do background gửi), **trước khi**
  chia câu/`chunkForSpeech()` cho giọng hệ điều hành và trước khi gửi `speak` cho native host.
  Vì vậy cả 2 engine luôn nhận cùng văn bản đã xử lý. Hàm thuần, không mạng, không model, không
  log.
- **Thứ tự**: (1) từ điển phát âm tùy chỉnh theo thứ tự rule → (2) chuẩn hóa built-in (nếu bật).
  URL, email, link/ảnh markdown và code span (`...`) được giữ nguyên, không bị sửa.
- **Built-in chuẩn hóa tiếng Việt** (toggle *Chuẩn hóa tiếng Việt trước khi đọc* trong popup,
  mặc định **bật**; tắt thì text gửi engine nguyên văn, từ điển vẫn áp dụng):
  - `10/2025` → "tháng mười năm hai nghìn không trăm hai mươi lăm";
  - `10/12/2025` → "ngày mười tháng mười hai năm hai nghìn không trăm hai mươi lăm";
  - `14:30` → "mười bốn giờ ba mươi" (`14:00` → "mười bốn giờ"; phút < 10 thêm "lẻ");
  - `50%` → "năm mươi phần trăm" (dấu `%` lẻ → "phần trăm");
  - `6,5 triệu đô` → "sáu phẩy năm triệu đô" (dấu phẩy là dấu thập phân; phần lẻ đọc từng chữ số).
  - Ngày/giờ không hợp lệ (`32/13/2025`, `25:99`) được giữ nguyên; số nguyên thuần như `2023`
    không bị đổi; kết quả sau cùng giới hạn `MAX_TEXT_LENGTH` (20 000 ký tự) cho an toàn.
- **Từ điển phát âm tùy chỉnh** (popup → card *Từ điển phát âm*): lưu trong
  `chrome.storage.sync` cùng các settings khác (khóa `speechDictionary` — nhờ vậy service worker
  tự đưa vào snapshot settings gửi offscreen), tối đa **100 rule** và **6000 byte JSON** để chừa
  quota 8 KB/item của `storage.sync`. Mỗi rule là một object JSON:

  ```json
  [
    { "find": "OpenAI", "replace": "ô pần ai" },
    { "find": "\\bAI\\b", "replace": "ây ai", "mode": "regex", "caseSensitive": true }
  ]
  ```

  - Mặc định: `mode: "literal"`, `wholeWord: true` (chỉ khớp trọn từ, không khớp giữa `apis`),
    `caseSensitive: false` (không phân biệt hoa thường). Đổi bằng `"wholeWord": false`,
    `"caseSensitive": true`; `"mode": "regex"` bật regex có kiểm soát (không tự thêm cờ lạ, dùng
    được nhóm bắt `$1`, nhưng bị chặn pattern sai cú pháp / khớp chuỗi rỗng / lượng từ lồng nhau
    và giới hạn độ dài).
  - Chống rule rỗng (`find` trống), rule quá dài (`find` > 80, `replace` > 200 ký tự) và vòng lặp
    (`replace` chứa lại `find`); mỗi rule chỉ chạy một lượt nên không lặp vô hạn. Lỗi validation
    hiện rõ theo số thứ tự rule trong popup (`Rule 2: ...`) và **không lưu** bản sai. Từ điển hỏng
    trong storage bị bỏ qua an toàn (đọc text gốc).
  - Nút trong popup: **Thêm rule mẫu** (chèn rule mẫu vào textarea để sửa), **Lưu** (validate rồi
    ghi storage), **Xóa hết** (lưu mảng rỗng), **Khôi phục mặc định** (về `DEFAULTS.speechDictionary`
    = `[]`).
- **Riêng tư**: không log nội dung text hay từ điển (offscreen/speech-rules không console.log
  text; popup chỉ báo số rule/thông báo lỗi validate).

## Làm sạch văn bản trước khi đọc (TEXT2SPEAK-16)

- **Thứ tự pipeline**: `cleanText()` (`lib/clean-text.js`) → từ điển phát âm tùy chỉnh →
  chuẩn hóa built-in → chia câu/chunk. `offscreen.js` gọi `cleanText()` ngay trong `handleSpeak`
  trước `prepareSpeechText()`, nên **cả VieNeu (native) lẫn giọng hệ điều hành** nhận cùng văn
  bản đã làm sạch. Chỉ văn bản gửi đi đọc bị đổi; nội dung copy gốc trên trang không bị đụng.
- **Hai toggle trong popup** (lưu `chrome.storage.sync`, đi kèm snapshot settings tới offscreen;
  mặc định **bật**):
  - *Làm sạch văn bản trước khi đọc* (`cleanText`): bỏ fenced code block, link/ảnh markdown
    (link giữ chữ hiển thị, ảnh bỏ), heading `#`, quote `>`, bullet `-`/`*`/`+`/`•`, marker
    nhấn mạnh `**`/`__`/`*`/`_` (giữ `snake_case`), dấu backtick inline, emoji/ký tự trang trí,
    URL trần và email (dấu câu cuối URL như `,`/`.` được giữ lại).
  - *Mở rộng viết tắt tiếng Việt* (`cleanAbbreviations`): danh sách nhỏ, khớp **trọn từ** theo
    biên chữ Unicode: `TP.HCM`/`TP HCM`/`TPHCM` → "thành phố Hồ Chí Minh", `TP.HN` → "thành
    phố Hà Nội", `TP` → "thành phố", `VN` → "Việt Nam", `VD` → "ví dụ", `v.v.` → "vân vân",
    `UBND`, `NXB`, `PGS.TS`/`PGS`/`GS`/`TS`/`ThS`/`BS`, `ĐH`, `CĐ`. Các viết tắt chữ hoa phân
    biệt hoa thường nên từ thường (`video`, `ví dụ`, `và`, `tp`, `VDS`…) không bị đổi.
- **Được giữ nguyên**: dấu câu `. , ; : ? ! …`, newline (để host/OS ngắt nghỉ đúng chỗ), số
  thập phân `6,5`/`3.14`, `%` và số như `2023` (`6,5 triệu đô.` / `2023 ổng nghỉ.` không bị
  phá); khoảng trắng gộp an toàn, dòng trống thừa gộp còn một newline; đầu vào/đầu ra giới hạn
  `MAX_TEXT_LENGTH` (20 000 ký tự). Hàm thuần, không DOM/mạng/log và **idempotent**
  (`cleanText(cleanText(x)) === cleanText(x)`).
- **Tùy chọn API thuần**: `cleanText(text, { markdown, emoji, removeUrls, removeEmails,
  abbreviations })` — mặc định `true`; đặt `removeUrls: false` / `removeEmails: false` để giữ
  nguyên URL/email (chúng không bị markdown/viết tắt sửa).

## Phím tắt, menu chuột phải & đọc clipboard

- **Phím tắt toàn cục** (khai báo trong `manifest.json` → `commands`, xử lý bằng
  `chrome.commands.onCommand` trong `background.js`):

  | Phím tắt mặc định | Việc | Lệnh (`commands` id) |
  | --- | --- | --- |
  | `Alt+Shift+R` | Đọc đoạn đang chọn | `read-selection` |
  | `Alt+Shift+P` | Tạm dừng / Tiếp tục | `toggle-pause` |
  | `Alt+Shift+S` | Dừng đọc | `stop` |

  Người dùng **đổi được phím tắt**: mở `chrome://extensions/shortcuts` (hoặc
  `edge://extensions/shortcuts`), tìm mục **Read Aloud Lite** và gán tổ hợp khác cho 3 lệnh trên;
  popup cũng liệt kê các phím tắt mặc định này. `Alt+Shift+R` gửi lệnh tới content script của tab
  đang hoạt động để đọc vùng chọn hiện tại qua đúng pipeline `tts/speak`; `Alt+Shift+P` và
  `Alt+Shift+S` điều khiển offscreen document nên hoạt động cả khi tab đang đọc không phải tab
  đang mở (trạng thái `playing`/`paused` được lấy từ offscreen trước khi chọn `tts/pause` hay
  `tts/resume`).

- **Menu chuột phải 5 mục** (`chrome.contextMenus`, tạo trong `boot()` khi cài/khởi động lại và
  cập nhật enable/disable theo ngữ cảnh):
  1. **Đọc đoạn đang chọn** — chỉ bật khi tab đang tập trung có vùng chọn (content script báo
     `tts/selection` khi selection đổi); bấm vào thì gửi `selectionText` cho content script chạy
     `startReading()` → `tts/speak` như nút nổi.
  2. **Đọc từ clipboard** — luôn bật; đọc clipboard rồi gửi text cho content script đọc qua cùng
     pipeline `tts/speak`.
  3. **Tạm dừng/Tiếp tục** — chỉ bật khi đang đọc (`playing`/`paused`); gửi `tts/pause` hoặc
     `tts/resume` tới offscreen.
  4. **Dừng đọc** — chỉ bật khi đang đọc; gửi `tts/stop` tới offscreen.
  5. **Tải audio (.wav)** — chỉ bật khi tab đang tập trung có vùng chọn; gửi command
     `export-selection` tới **đúng frame được bấm** (`info.frameId`, mặc định 0) thay vì
     broadcast mọi iframe, để content script tổng hợp vùng chọn qua native host VieNeu và tải
     tệp WAV (xem mục [Xuất audio WAV](#xuất-audio-wav-text2speak-19)).

  Trạng thái bật/tắt được đồng bộ từ event `playback`/`stopped` của offscreen
  (`chrome.contextMenus.update`) và từ thông báo selection của content script.

- **Đọc clipboard theo MV3 (ghi rõ quyền & cách làm)**: manifest xin thêm `contextMenus`,
  `clipboardRead` và `downloads` (không xin `tabs`/`scripting`/`activeTab`). Service worker không có
  `navigator.clipboard` và không có DOM, nên việc đọc clipboard diễn ra trong **offscreen
  document** (message `tts/clipboard/read`, target `offscreen`; offscreen document được tạo với
  lý do `AUDIO_PLAYBACK` + `CLIPBOARD`): thử `navigator.clipboard.readText()` trước, nếu trình
  duyệt từ chối (document không được focus) thì fallback sang `<textarea>` ẩn +
  `document.execCommand('paste')` nhờ quyền `clipboardRead`. Kết quả trả về background rồi gửi
  content script của tab đang dùng.
- **Lỗi & toast**: clipboard rỗng → toast *"Clipboard trống - hãy sao chép văn bản trước khi
  đọc."*; clipboard bị chặn/không có quyền → toast *"Không đọc được clipboard: trình duyệt đang
  chặn hoặc chưa cấp quyền đọc clipboard."*; bấm "Đọc đoạn đang chọn" khi không có selection →
  toast *"Chưa có đoạn văn bản nào được chọn."*. Văn bản clipboard/selection dài quá 20 000 ký
  tự được cắt như vùng chọn thường và có toast báo.
- **Không hồi quy**: nút nổi khi bôi đen, thanh Tạm dừng/Dừng, `Esc` và các flow selection cũ
  giữ nguyên; menu/shortcut chỉ gọi lại `startReading()` và các message phát đã có.

## Đọc toàn trang, highlight & nhớ vị trí theo URL (TEXT2SPEAK-15)

- **Popup → card *Đọc toàn trang*** (`popup.html` / `popup.js`):
  - **Đọc trang này** (`#readPageButton`) gửi command `read-page` (mode `start`) tới content
    script của tab đang mở — chỉ frame 0 (`frameId: 0`), iframe bỏ qua — để trích nội dung chính
    và đọc từ đầu.
  - **Tiếp tục đọc từ đoạn đã dừng** (`#resumePageButton`, mode `resume`) chỉ hiện khi URL hiện
    tại đã có vị trí lưu trong `chrome.storage.local`; kèm **Đọc từ đầu**
    (`#restartPageButton`) và **Xóa vị trí đã lưu** (`#clearPagePositionButton`).
  - Trang không phải `http:`/`https:` (chrome://, edge://, trang nội bộ) ⇒ nút đọc bị tắt kèm
    giải thích; tab chưa có content script/chưa tải xong ⇒ hint lỗi rõ ràng. Popup tự cập nhật
    lại khi storage `local` đổi (`readingPositions`).
- **Trích nội dung chính** (DOM walk trong `content.js` không sửa DOM trang; heuristic thuần
  trong `lib/article.js` để test):
  - Bỏ qua thẻ nhiễu `nav`, `aside`, `footer`, `script`, `style`, `noscript`, `template`,
    `iframe`, `svg`, `canvas`, `form`, `button`, `select`, `textarea`, `input`, `dialog`,
    `menu`; bỏ role `navigation`/`complementary`/`contentinfo`/`banner`/`search`/...; bỏ phần
    tử `hidden`, `aria-hidden="true"`, `display:none`/`visibility:hidden` và id/class giống
    quảng cáo/chia sẻ/bình luận/sidebar/newsletter (`ad`, `ads`, `advert`, `sponsor`, `promo`,
    `banner`, `social`, `share`, `related`, `comments`, `sidebar`, `cookie`, `popup`, ...).
  - Heuristic chọn gốc nội dung: quét `article`, `main`, `[role="main"]`,
    `[itemprop="articleBody"]` và khối có class/id chứa `article`/`content`/`post`/`entry`/
    `markdown`/`prose`...; chấm điểm `scoreCandidate()` = `textLength - 2×linkTextLength +
    20×paragraphCount` + bonus tag `article` 300 / `main` 250 / `articleBody` 200; bỏ qua ứng
    viên dưới 80 ký tự; không có ứng viên nào thì fallback `body`.
  - Các khối block lá (đoạn, tiêu đề, mục danh sách, ...) trở thành từng **đoạn đọc**; tổng
    nội dung giới hạn an toàn **20 000 ký tự** và tối đa **500 đoạn** (cùng mức `MAX_TEXT_LENGTH`
    20 000 của selection mode), cắt ở ranh giới từ và có toast báo nếu trang dài hơn.
  - Trang rỗng sau khi bỏ nhiễu ⇒ toast *"Không tìm thấy nội dung chính để đọc - hãy bôi đen đoạn văn bản rồi bấm Đọc."*, không gọi engine.
- **Dùng chung pipeline speak/pause/resume/stop**: mỗi đoạn trích được gửi bằng đúng message
  `tts/speak` hiện có, nối tiếp khi offscreen phát event `ended`; vì vậy `tts/pause`,
  `tts/resume`, `tts/stop` (thanh nổi, `Esc`, phím tắt, menu chuột phải, popup) giữ nguyên hành
  vi. Hết đoạn cuối ⇒ dọn highlight và xoá vị trí đã lưu của URL.
- **Highlight đoạn đang đọc + auto-scroll**:
  - Ưu tiên **CSS Custom Highlight API**: `CSS.highlights.set('read-aloud-current', new
    Highlight(range))` kèm `<style>` tiêm một lần `::highlight(read-aloud-current)` (nền xanh
    nhạt); không thêm node vào nội dung trang.
  - Fallback khi API thiếu hoặc ném lỗi: overlay `#fb-reader-highlight-overlay` với các rect
    `position: fixed; pointer-events: none` (không đổi DOM nội dung/layout), cập nhật khi
    scroll/resize và xoá sạch khi clear.
  - Auto-scroll nhẹ: chỉ cuộn `scrollIntoView({ block: 'center', behavior: 'smooth' })` (hoặc
    `scrollTo`) khi đoạn hiện tại không nằm trọn trong vùng viewport an toàn
    (`shouldScrollIntoView`, margin 8%).
  - Dọn highlight khi stop/ended/error/teardown; **đọc selection thường không highlight**
    (`startReading()` gọi `endPageSession()` trước khi đọc).
- **Nhớ vị trí theo URL** (`chrome.storage.local`, key `readingPositions` — map
  `url -> { index, offset, anchor, updatedAt }`, giữ tối đa 100 URL mới nhất):
  - `normalizePageUrl()` chỉ nhận `http:`/`https:`, bỏ `#hash`, giữ query; URL khác
    (chrome://, file://) không lưu/không resume.
  - Lưu `index` (đoạn 0-based), `offset` (ký tự bắt đầu đoạn trong text trang), `anchor` (tối đa
    60 ký tự đầu đã chuẩn hoá) và `updatedAt`; **không lưu toàn bộ nội dung trang**. Mỗi lần
    bắt đầu một đoạn, vị trí được ghi lại; nếu URL hiện tại khác URL lúc bắt đầu (SPA điều
    hướng) thì bỏ qua việc ghi.
  - Resume dùng `resolveResumeIndex()`: so khớp anchor trước (nội dung dịch chuyển vẫn tìm đúng
    đoạn), rồi mới dùng `index`; anchor không còn khớp (nội dung đổi/rỗng) ⇒ đọc từ đầu. Đọc
    hết trang ⇒ xoá bản lưu của URL. Dừng giữa chừng/lỗi ⇒ giữ vị trí đoạn hiện tại để *Tiếp
    tục đọc từ đoạn đã dừng*.
  - *Xóa vị trí đã lưu* trong popup xoá entry của URL hiện tại (ghi thẳng
    `chrome.storage.local` bằng helper `lib/article.js`).
- **Kiểm thử**: `tests/article.test.js` phủ `lib/article.js` (nhiễu/chấm điểm, anchor/offset,
  storage/prune/resume, `supportsCssHighlights`, `shouldScrollIntoView`), block helper trích
  từ `content.js` chạy trên DOM giả (extraction bỏ nav/aside/footer/script/quảng cáo, fallback
  `body`, trang rỗng, cắt 20 000 ký tự, CSS Highlight + fallback overlay + clear, auto-scroll),
  parity `content.js` ↔ `lib/article.js`, và static pins popup/README.

## Cache audio trên đĩa & pre-synthesize câu kế tiếp (TEXT2SPEAK-18)

- **Vị trí & định dạng**: host lưu PCM thô của từng câu đã tổng hợp tại
  `%LOCALAPPDATA%\ReadAloudLite\cache`. Tên tệp là `<sha256>.pcm` (64 ký tự hex thường
  + `.pcm`) — **không chứa văn bản hay giọng**; nội dung là PCM float32 little-endian,
  48 kHz, mono (không header WAV; WAV và khoảng lặng dấu câu được thêm sau theo từng yêu cầu).
- **Khóa cache**: `sha256` của `version + model + sample rate + voice + sentence text`
  (nối bằng NUL). Tùy chọn pause không nằm trong khóa (khoảng lặng được nối sau khi lấy PCM
  cache) và tốc độ phát cũng không (trình duyệt áp dụng `playbackRate`).
- **Giới hạn & LRU**: mặc định **256 MB**, đổi bằng biến môi trường `READALOUD_CACHE_MB`
  (`0` tắt cache đĩa — không đọc/ghi, nhưng **Xóa cache audio** vẫn dọn thư mục; giá trị
  trống/sai/không hữu hạn/âm ⇒ quay về 256 MB). Mỗi lần đọc cache cập nhật mtime; khi vượt
  hạn mức, tệp `.pcm` cũ nhất theo mtime bị xoá trước (không xoá tệp vừa ghi).
- **Ghi atomic & không fatal**: ghi vào `<hash>.<pid>.tmp` rồi `os.replace`; mọi lỗi hệ
  điều hành của cache đều bị bỏ qua (đọc trượt/không ghi được/không xoá được) — không ảnh
  hưởng việc đọc. Log chỉ ghi metadata (giọng, số ký tự, số giây audio, tên loại lỗi), không
  bao giờ ghi văn bản hay nội dung cache. Cache hit tồn tại **sau khi khởi động lại host**.
- **Pre-synthesize câu kế tiếp (lookahead)**: trong một yêu cầu `speak` nhiều câu, một
  producer thread tổng hợp câu *k+1* ngay khi frame cuối câu *k* được xếp hàng — bắt đầu
  trước khi câu *k* gửi xong/phát xong; hàng đợi giới hạn `PREFETCH_MAX_FRAMES = 4`.
  Câu đầu vẫn tổng hợp ngay không chờ trước nên độ trễ frame đầu không đổi; mọi frame vẫn
  chỉ phát cho job đang hoạt động và `final:true` chỉ ở frame cuối của câu cuối. `stop`/
  hủy dừng producer và bỏ các frame cũ còn trong hàng đợi.
- **Popup**: card **Cache audio (VieNeu)** hiển thị dung lượng/số tệp/hạn mức hiện tại
  (`cache_stats`) và nút **Xóa cache audio** (`clear_cache`). Xóa an toàn: chỉ xóa tệp cache
  đúng mẫu trong thư mục cache của host (không đệ quy, không theo symlink), không đụng
  model/giọng/cài đặt.
- **Protocol additive**: thêm hai message `cache_stats` →
  `{ok:true, request_id, cache_bytes, cache_files, cache_max_bytes, cache_enabled}` và
  `clear_cache` → `{ok:true, request_id, cleared_bytes, cleared_files}`; lỗi cache không
  tạo mã lỗi mới (trả `ok:true` với giá trị 0/an toàn). Popup gửi `CACHE_MSG.STATS` /
  `CACHE_MSG.CLEAR` (`lib/constants.js`) qua background → native host.
- **Kiểm thử**: `tests/tts-engine.test.js` / `tests/host-protocol.test.js` /
  `tests/native.test.js` và các test cache của task này phủ khóa/cache đĩa, LRU, xóa an
  toàn, protocol `cache_stats`/`clear_cache`, prefetch và UI popup.

## Xuất audio WAV (TEXT2SPEAK-19)

- **Hai lối vào**:
  - Menu chuột phải **Tải audio (.wav)** (`MENU_IDS.EXPORT_SELECTION`, chỉ bật khi tab đang
    tập trung có vùng chọn) gửi command `export-selection` + `selectionText` tới **đúng frame
    được bấm** (`sendToTab(tabId, message, { frameId: info.frameId ?? 0 })`) — không broadcast
    mọi iframe nên chỉ một content script xử lý, không race `EXPORT_BUSY`/xuất nhầm vùng chọn;
    lỗi không có vùng chọn → toast *"Chưa có đoạn văn bản nào được chọn."*.
  - Nút popup **Tải WAV trang này** (`#exportPageButton`, cùng trạng thái bật/tắt với nút Đọc
    trang) gửi command `export-page` tới frame 0; content script trích nội dung chính bằng
    `extractMainContent(document)` (cùng heuristic của Đọc toàn trang) rồi xuất phần đầu tối đa
    3 000 ký tự kèm toast nếu trang dài hơn.
- **Chỉ native host VieNeu**: WAV được tổng hợp qua đúng native host 48 kHz / 16-bit / mono
  (cùng voice/tốc độ/tùy chọn pause và cùng pipeline `cleanText` → từ điển → chuẩn hóa tiếng
  Việt như khi đọc). Engine `system` (giọng hệ điều hành) **không xuất được tệp** → trả lỗi
  *"Giọng hệ điều hành không xuất được tệp WAV. Hãy chọn VieNeu (native) hoặc chế độ Tự động
  khi host VieNeu sẵn sàng."*; host chưa cài/chưa kết nối → lỗi *"Chưa kết nối được bộ đọc
  VieNeu (native host chưa cài hoặc chưa sẵn sàng). Giọng hệ điều hành không xuất được tệp
  WAV - hãy chạy install.ps1 / scripts\update-host.ps1 rồi thử lại."*.
- **Thu thập frame trong service worker**: port native nằm ở `background.js` nên bộ thu thập
  export (`exportJob`) cũng nằm đó, không phụ thuộc offscreen document (có thể bị Chrome đóng
  sau ~30 s idle). Host trả các frame WAV cho từng câu/lát kích thước, mỗi frame là một tệp WAV
  hoàn chỉnh (`{ok:true, request_id, seq, final, sample_rate:48000, audio_b64}`) rồi
  `{ok:true, request_id, done:true}`. Frame của `request_id` export được chặn ngay trong
  `onHostFrame` trước `relayHostFrame` nên không bao giờ lọt tới player. Background giải base64
  từng frame, gỡ header 44-byte của mỗi frame (`extractPcmFromWav`), nối PCM đúng thứ tự `seq`
  (khoảng lặng dấu câu/đoạn đã được host nướng sẵn vào PCM nên giữ nguyên từng mẫu, không rơi/
  nhân đôi byte) rồi viết một header WAV chuẩn 44-byte (`buildWav` trong `lib/wav.js`).
- **Tải tệp an toàn qua Blob URL (không dùng `data:` URL)**: service worker không có DOM/
  `Blob`/`URL.createObjectURL`, và đường `data:` URL của Chrome bị giới hạn IPC (~2 MB) nên
  không chứa nổi tệp WAV nhiều MB. Vì vậy background chuyển WAV cuối sang offscreen document
  bằng protocol additive `EXPORT_MSG` trong `lib/constants.js`:
  `BLOB_START` (`tts/export/blob-start`, `{id}`) mở bộ đệm; `BLOB_CHUNK`
  (`tts/export/blob-chunk`, `{id, index, bytes_b64}`) gửi từng khối base64 ~1,5 MiB
  (`BLOB_CHUNK_BYTES = 0x180000` byte, chia hết cho 3 nên mỗi khối không có padding); mỗi
  message nhỏ gọn, không vượt giới hạn data-URL; `BLOB_COMMIT`
  (`tts/export/blob-commit`, `{id}`) để offscreen ghép `Blob(parts, {type: WAV_MIME})`, gọi
  `URL.createObjectURL(blob)` trả `{ok:true, url, bytes}` và hẹn `URL.revokeObjectURL(url)`
  sau ~60 s. Background gọi `chrome.downloads.download({ url: blobUrl, filename,
  saveAs:false, conflictAction:'uniquify' })`; manifest xin thêm quyền `downloads`. Tên tệp do
  `wavFilename()` sinh từ thời gian UTC: `read-aloud-YYYYMMDD-HHMMSS.wav` — chỉ gồm
  `[a-z0-9.-]`, **không chứa văn bản người dùng**. Lỗi mở/ghi/ghép Blob → `DOWNLOAD_FAILED`
  (`Không tải được tệp WAV: ...`); không còn đường `data:` URL nào.
- **Không phá playback đang chạy (dừng có thông báo)**: host chỉ có **một slot tổng hợp**.
  Trước khi xuất, background kiểm tra trạng thái phát; nếu đang đọc thì gửi `tts/stop` tới
  offscreen kèm `skipNativeStop: true` (để một lệnh `stop` native muộn không hủy job export),
  reset trạng thái phát và hiện toast *"Đã dừng đọc để xuất tệp WAV."*. Đọc mới trong lúc
  export (`MSG.NATIVE_SPEAK`) hoặc lệnh dừng (`MSG.NATIVE_STOP`) sẽ hủy export với lỗi rõ
  (`SUPERSEDED`: *"Đã hủy xuất WAV vì có lệnh đọc mới."*, `CANCELLED`: *"Đã hủy xuất WAV."*).
- **Giới hạn & lỗi**: `EXPORT_LIMITS` trong `lib/constants.js` — tối đa **3 000 ký tự** văn bản
  thô (content script cắt ở ranh giới từ và báo toast; background chặn sớm input thô > 3 000
  bằng `TOO_LONG`). Tiền xử lý (`cleanText`/từ điển/chuẩn hóa ngày-giờ-`%`-số thập phân) có thể
  làm văn bản đã ≤ 3 000 phình to hơn: khi đó background **không** báo `TOO_LONG` mà cắt phần
  đã chuẩn hóa ở ranh giới từ (khoảng trắng/xuống dòng) còn **3 000 ký tự đầu** rồi mới gửi
  host (`speak`), khớp toast *"chỉ xuất WAV phần đầu"* của content. Ngoài ra tối đa **24 MB**
  PCM/WAV (tệp cuối +44 byte header; vượt → `TOO_LARGE` kèm dừng host), **timeout 10 phút**
  (`TIMEOUT`, dừng host). Các mã khác: `EXPORT_BUSY`, `EMPTY_TEXT`,
  `BAD_FRAME` (frame WAV hỏng → dừng host), `NO_AUDIO` (host xong mà không có frame),
  `DOWNLOAD_FAILED` (lỗi `chrome.downloads`), `NATIVE_UNAVAILABLE`, `HOST_CRASHED`,
  `HOST_STOPPED`. Khi export chạy, background giữ host sống kể cả khi offscreen đã đóng/preload
  tắt (`onAudioDocumentGone`).
- **Sự kiện & toast**: background phát event `{type:'export', state:'done', filename}` hoặc
  `{type:'export', state:'error', code, error}` tới tab + popup; content hiện *"Đã tải tệp WAV:
  &lt;filename&gt;"* / thông báo lỗi, popup cập nhật dòng trạng thái card Đọc toàn trang. Kết
  quả khởi động export trả `{ok:true, started:true}` (toast *"Đang tạo tệp WAV…"*) hoặc
  `{ok:false, code, error}`.
- **Riêng tư**: không ghi nội dung văn bản vào log, thông báo lỗi, tên tệp hay `console.*`;
  lỗi chỉ nêu mã lỗi/thông điệp chung. `lib/wav.js` là module thuần (không Node `Buffer`/`fs`,
  chạy Node 22 + browser) có `parseWav`, `extractPcmFromWav`, `buildWavHeader`, `buildWav`,
  `mergeWavFrames`, `bytesToBase64`/`base64ToBytes`, `wavFilename`.

## Cài đặt

> Hướng dẫn đầy đủ từ **máy trống** (tải gì, tải ở đâu, lệnh từng bước, cấu hình, kiểm tra,
> xử lý sự cố, gỡ cài đặt): [`docs/setup.md`](docs/setup.md). Dưới đây là bản tóm tắt nhanh.
>
> **Tải ở đâu:** repo công khai <https://github.com/Bluesky2112/reader-extension>. Extension
> **không có trên Chrome Web Store** — bạn tải mã nguồn rồi nạp bằng **Load unpacked** (bước 2).

0. Tải mã nguồn: `git clone https://github.com/Bluesky2112/reader-extension.git` (hoặc
   [ZIP main](https://github.com/Bluesky2112/reader-extension/archive/refs/heads/main.zip)).
   Tránh đặt repo trong `Program Files` hoặc thư mục đồng bộ OneDrive.

1. **Cài đặt một lệnh cho máy mới** (không cần admin) — tại thư mục gốc repo (nơi có
   `manifest.json`):

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1
   ```

   Script idempotent này tự cài **Python 3.11 64-bit** per-user nếu chưa có (winget, fallback
   installer python.org silent), tạo venv `%LOCALAPPDATA%\ReadAloudLite\venv` +
   `pip install -r host\requirements.txt` (`vieneu`, `onnxruntime`, `soundfile`, `librosa`), tải
   model VieNeu (~581 MB: backbone chỉ subset `onnx_update/*` ~475 MB — **không** tải cả repo
   ~10 GB — + codec MOSS) vào `%LOCALAPPDATA%\ReadAloudLite\models`, tạo
   `%APPDATA%\CVSS\voices\voices.json` (25 giọng từ package `vieneu`, không ghi đè file đã có),
   chạy `host\install.ps1` (copy host vào `%LOCALAPPDATA%\ReadAloudLite`, ghi manifest native +
   registry `HKCU` Chrome/Edge/Chromium/Brave) và chạy `host\_smoke.py`. Xem trước:
   `-WhatIf`; các cờ `-Offline`, `-SkipModel`, `-PythonPath`, `-ModelDir`, `-VoicesFile`,
   `-InstallDir`, `-Verbose`. Chi tiết từng bước thủ công (low-level) và xử lý sự cố:
   [`docs/setup.md`](docs/setup.md). Chỉ khi chạy test mới cần **Node.js ≥ 22**
   (<https://nodejs.org/en/download/>).

2. `edge://extensions` (hoặc `chrome://extensions`) → Developer mode → **Load unpacked**
   → chọn thư mục repo này. Sau khi sửa code, bấm **Reload**.
   **Lưu ý MV3 (nguyên nhân bug "bôi đen không thấy nút" lần đầu):** content script chỉ
   tự chạy ở tab **mở mới**; tab đang mở trước khi Load unpacked/Reload chưa có nó →
   mở tab mới hoặc F5 tab đó. E2E (`npm run test:e2e`) luôn dùng tab mới để kiểm chứng.
3. Popup phải hiện **25 giọng**, mặc định `Adam bựa`, và báo `VieNeu (native)`.
4. Bôi đen văn bản → **🔊 Đọc**.

### Cập nhật host sau khi pull/merge code `host/`

Merge repo **không** tự cập nhật bản host đã cài trong `%LOCALAPPDATA%\ReadAloudLite\host`
(native manifest trỏ vào bản copy đó), và tiến trình python đang chạy còn giữ
`tts_engine.py` cũ trong RAM. Khi code `host/` thay đổi, chạy lại **một lệnh** từ thư mục gốc
repo (idempotent, không cần admin):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1
# hoặc tường minh: ... .\scripts\bootstrap.ps1 -Mode update   (thêm -WhatIf / -NoKill nếu muốn)
```

`-Mode auto` (mặc định) thấy đã có `launcher.cmd` nên chạy luồng update: đọc cấu hình
Python/model/voices từ `host\launcher.cmd` hiện có, **kiểm tra và sửa** đường dẫn sai/thiếu
(ví dụ Python không import được packages hoặc model dir không tồn tại → dùng tham số/auto-detect),
rồi gọi `scripts\update-host.ps1` (low-level, CLI cũ vẫn tương thích): chạy `host\install.ps1`
(copy host mới + sinh lại `launcher.cmd`), dừng đúng tiến trình host python có command line
`ReadAloudLite\host\host.py`, rồi chạy `host\_smoke.py` để xác nhận host mới tổng hợp được
tiếng. Sau đó **Reload** extension trong `edge://extensions` / `chrome://extensions` và
**Reload tab** đang đọc.

`scripts\update-host.ps1` vẫn chạy trực tiếp được nếu chỉ muốn bước cập nhật low-level (hỗ trợ
`-WhatIf`, `-NoKill`, `-PythonPath`/`-ModelDir`/`-VoicesFile`/`-InstallDir`).

Khởi động lại trình duyệt hoặc reboot **không** cần chạy script: trình duyệt tự spawn
`launcher.cmd` đã cài (host cũng tự thoát khi port đóng/EOF). Chỉ chạy lại khi code `host/`
trong repo đổi (hoặc popup báo **Host cũ — cần cập nhật**; host báo
`host_version`/`host_build` trong frame `pong`/`status`, extension so với
`MIN_HOST_VERSION` trong `lib/constants.js` và cảnh báo nếu thiếu version hoặc cũ hơn,
không chặn đọc).

Kiểm tra đã đúng bản: popup hiển thị phiên bản host + trạng thái model, hoặc so
`(Get-FileHash "$env:LOCALAPPDATA\ReadAloudLite\host\tts_engine.py").Hash` với
`host\tts_engine.py` trong repo.

Gỡ: `powershell -ExecutionPolicy Bypass -File .\host\uninstall.ps1` — đọc cảnh báo về
venv/model nằm trong `%LOCALAPPDATA%\ReadAloudLite` (bị xoá cùng thư mục cài host) ở
[`docs/setup.md`](docs/setup.md) bước 11 trước khi gỡ.

## Kiến trúc

```
content.js              UI trong trang: nút Đọc/Dừng, toast, watchdog. Không tổng hợp.
background.js           Service worker: chủ sở hữu settings, port native (connectNative), tạo offscreen, router tin nhắn.
offscreen.html/.js      AudioContext + hàng đợi phát + fallback giọng OS; nhận frame host qua runtime message.
lib/constants.js        Kiểu dữ liệu/giá trị mặc định dùng chung (MSG, DEFAULTS, ENGINES…).
lib/settings.js         Hợp đồng settings dùng chung: danh sách khóa whitelist, validate/import/export JSON có version, reset defaults và migration settings cũ (thuần JS, test được bằng Node).
options.html/.js        Trang Cài đặt đầy đủ: engine/voice/rate/preload/system voice, từ điển phát âm (thêm/sửa/xóa/reset), pause/smooth, clean text, cache, trạng thái host/version, xuất/nhập/reset JSON.
lib/native.js           Hằng số + tiện ích native messaging (thuần JS, test được bằng Node).
lib/text.js             Cắt câu/mệnh đề cho fallback giọng OS (có kiểm thử).
lib/playback.js         Hàng đợi phát gapless, hỗ trợ playbackRate (có kiểm thử).
lib/wav.js              Ghép PCM các frame WAV của host, tạo header WAV 48 kHz/16-bit/mono, base64, tên tệp an toàn (có kiểm thử).
host/host.py            Vòng stdio native host: 4-byte LE + UTF-8 JSON, worker + watchdog.
host/tts_engine.py      Nạp lười VieNeu, 25 giọng, chia câu, PCM 16-bit mono 48 kHz, cache RAM + cache đĩa PCM.
host/install.ps1        Cài host, ghi registry HKCU (idempotent, không cần admin); low-level, không tự tải gì.
host/uninstall.ps1      Gỡ host: xoá registry HKCU + thư mục cài đặt.
scripts/bootstrap.ps1   Bootstrap 1 lệnh cho máy mới (Python 3.11 + venv + packages + model + voices.json + host + smoke) và update host khi code `host/**` đổi.
scripts/update-host.ps1 Cập nhật host một lệnh (low-level): install lại + dừng đúng host cũ + chạy `_smoke.py`.
docs/native-host.md     Hướng dẫn cài/cập nhật nhanh native host.
docs/setup.md          Hướng dẫn cài đặt từ số 0: native host, load unpacked, kiểm tra, xử lý sự cố.
docs/why-vieneu.md      Vì sao chọn kiến trúc này (tiếng Việt, kèm số đo).
tests/                  Unit + tích hợp host thật (`host-protocol.test.js`) + E2E Edge (`e2e/`).
```

Không có bước build: extension nạp trực tiếp từ repo, các module là ES modules gốc.

Port native nằm trong **service worker** (`background.js`), không phải offscreen document: trên
Chromium thật (kiểm bằng CDP, Edge 159) `chrome.runtime.connectNative` là `undefined` trong
offscreen document. Offscreen chỉ giữ AudioContext/hàng đợi phát và nhận từng frame host qua
runtime message (`tts/native/frame`); mọi message `NATIVE_*` khác do service worker trả lời, và
frame host chỉ được chuyển cho offscreen document (không bao giờ cho content script).

Để service worker không bị đóng sau ~30 s rảnh, port native trong service worker giữ SW + host
sống (Chrome 105+); offscreen document giữ thêm port `readaloud-keepalive` và gửi message nhỏ mỗi
20 s (một port im lặng không đủ trên Edge 159). Mỗi 20 s service worker còn gửi một frame `status`
tới host kèm deadline `ping`, nên một host treo bị phát hiện và thay bằng backoff thay vì "trông
ấm". **Đo thật (Edge 159, headless, 2026-12-13, probe 35 s idle):** Chrome đóng offscreen document
(`offscreen=0`) nhưng host/model **vẫn sống** (không `stdin EOF`, không nạp lại); lần đọc kế tiếp
tạo lại offscreen và dùng model ấm — `first_frame` 0,66–0,91 s thay vì 1,4–3,0 s. Preload tắt thì
host nhận EOF ngay, không spawn lại, và lần đọc sau nạp nguội.

## Phát triển

```bash
npm.cmd test        # unit + tích hợp host thật: node --test "tests/**/*.test.js"
npm.cmd run test:e2e # E2E Edge thật: load unpacked, bôi đen → Đọc → host.log speak done
```

Yêu cầu Node >= 22 (<https://nodejs.org/en/download/>). Trên Windows, PowerShell có thể chặn `npm.ps1` (execution policy):
dùng `npm.cmd test` hoặc gọi thẳng `node --test "tests/**/*.test.js"`. `test:e2e` cần
Edge và native host đã cài (`host/install.ps1`); script tự SKIP kèm lý do nếu thiếu,
và tự chạy lại ở chế độ có cửa sổ nếu headless không dựng được extension. Đổi đường dẫn
Edge bằng `EDGE_BIN=...`, ép có cửa sổ bằng `E2E_HEADED=1`.

## Options page, import/export cấu hình & nghe thử nhanh (TEXT2SPEAK-20)

- **Trang Cài đặt (`options.html` + `options.js`)**: mở từ link **Mở cài đặt** trong popup
  (`chrome.runtime.openOptionsPage()`) hoặc `chrome://extensions` → Chi tiết → Tùy chọn
  (`manifest.json` khai báo `options_ui.page = "options.html"`, `open_in_tab: true`). Trang quản lý
  tập trung mọi settings đang lưu trong `chrome.storage.sync`: bật/tắt extension, engine
  (`auto`/`native`/`system`), giọng VieNeu, giọng hệ điều hành dự phòng, tốc độ 0.5–2.0x, preload,
  chuẩn hóa tiếng Việt, làm sạch văn bản + mở rộng viết tắt, 3 khoảng pause (phẩy/kết câu/xuống dòng)
  và đọc mượt, từ điển phát âm (**thêm/sửa/xóa/khôi phục mặc định**), cache audio (xem dung lượng/làm
  mới/xóa) và trạng thái native host/version (cảnh báo **Host cũ — cần cập nhật**).
- **Popup gọn**: giữ các điều khiển chính (bật/tắt, engine, giọng, trạng thái phát, đọc trang, nghe
  thử nhanh, preload, tốc độ), gom phần nâng cao vào mục `<details>` gập được, và có link **Mở cài đặt**.
- **Import/Export settings JSON (`lib/settings.js`)**: schema có version
  `read-aloud-lite/settings` + `version: 1` (`SETTINGS_SCHEMA_VERSION = 1`). `serializeSettingsExport()`
  tạo JSON đầy đủ; `exportSettingsToFile()` điền textarea và tải tệp
  `read-aloud-lite-settings.json`; `copySettingsToClipboard()` sao chép JSON; người dùng có thể dán JSON
  vào textarea hoặc chọn tệp `.json` để nhập. `importSettings()` / `parseSettingsImport()` validate
  chặt: chỉ chấp nhận các khóa whitelist trong `lib/settings.js` (union `DEFAULTS` + `PAUSE_DEFAULTS`),
  đúng kiểu/độ dài/ngưỡng (rate, pause ms, voiceId, systemVoiceName), từ điển phải là mảng rule hợp lệ
  (`find`/`replace`/`mode`/`wholeWord`/`caseSensitive`, không khóa lạ, regex hợp lệ, không vòng lặp,
  trong giới hạn `DICTIONARY_LIMITS`), từ chối khóa lạ ở cấp ngoài cùng hoặc trong `settings`, sai
  schema/version, JSON lỗi hoặc quá 64 KB. Khóa thiếu khi nhập được merge với defaults
  (`resetSettings()`/`settingsDefaults()`); dữ liệu xấu bị từ chối rõ ràng và không ghi gì vào storage.
  **Round-trip** export → import giữ nguyên cấu hình.
- **Migration settings cũ**: `migrateStoredSettings()` (gọi từ `migrateSettings()` trong `background.js`
  lúc cài/khởi động) đưa `engine: 'neural'` → `native`, giọng Piper cũ → giọng VieNeu mặc định, bỏ
  dictionary hỏng, clamp rate/pause và chuẩn hóa boolean; `settingsFromStorage()` đọc an toàn mọi giá
  trị cũ. Mọi thành phần dùng đúng cùng bộ khóa `chrome.storage.sync` (`DEFAULTS` + `PAUSE_DEFAULTS`):
  popup, options, background và offscreen (nhận settings snapshot qua message).
- **Nghe thử nhanh trong popup**: ô **Dán text để nghe thử** + nút **Nghe thử** / **Dừng** gửi
  `MSG.SPEAK` / `MSG.STOP` qua đúng pipeline hiện tại (background đính settings hiện tại, offscreen
  làm sạch văn bản → từ điển → chuẩn hóa → engine `auto`/`native`/`system`), không cần bôi đen tab và
  không ghi đè settings. Trạng thái nút/ thông báo được điều khiển bởi
  `createQuickTestController()` theo event `playback`/`stopped`/`ended`/`error`.

## Accessibility: đọc từ câu được click / từ con trỏ + cỡ chữ & theme popup (TEXT2SPEAK-21)

- **Đọc từ đây (click câu/đoạn khi đang đọc trang)**:
  - Khi một phiên đọc toàn trang đang hoạt động (`pageSession` + `speaking`), capture listener
    `click` trên `document` (`onPageClick`) xác định đoạn chứa vị trí click bằng
    `resolveCursorSegmentIndex()` (caret tại toạ độ click → node target → selection start, cùng
    helper thuần trong `lib/article.js` và block `[article-helpers]` của `content.js`):
    `findSegmentIndexForNode()`, `caretPositionAtPoint()` (`caretRangeFromPoint` rồi
    `caretPositionFromPoint`), `findSegmentIndexForPosition()`, `selectionStartPosition()`.
  - Click vào đoạn khác gọi `jumpToPageSegment(index)`: cập nhật `pageSession.index`, gọi
    `speakPageSegment()` để **highlight đoạn mới** (`highlightSegment`), auto-scroll, lưu vị trí
    mới; offscreen `handleSpeak()` tự huỷ im lặng câu cũ (`cancelActive({ silent: true })`) nên
    vị trí cũ dừng sạch, không phát chồng và không sinh event `ended`/`stopped` giả.
  - **Không cản click thường khi không ở chế độ đọc**: `onPageClick` return ngay nếu không có
    `pageSession`/`speaking`; khi đang đọc, click vào link/form control (`a`, `button`, `input`,
    `select`, `textarea`, `label`, `summary`, `details`, `video`, `audio`, `contenteditable`)
    vẫn được để trình duyệt xử lý bình thường.
  - Click vào chính nút nổi của extension (`#fb-reader-*`) bị bỏ qua; `Escape` vẫn dừng đọc.
- **Đọc từ con trỏ**:
  - Nút **Đọc từ con trỏ** (`#readFromCursorButton`) trong card *Đọc toàn trang* của popup gửi
    command `read-from-cursor` tới content script frame 0 (iframe bỏ qua).
  - `readFromCursor()` lấy vị trí con trỏ theo thứ tự: toạ độ click/cursor gần nhất
    (`rememberPointer` trên `mousedown`/`mouseup` + `caretRangeFromPoint`/`caretPositionFromPoint`)
    → selection start (`window.getSelection()`), fallback về **đầu đoạn chứa caret** (index của
    đoạn được trả về và đọc từ đầu đoạn đó qua `startPageReading('start', index)`); nếu con trỏ
    ngoài nội dung chính nhưng đang bôi đen văn bản thì đọc đoạn selection; không có gì thì toast
    hướng dẫn. Vị trí cũ được dọn sạch (đổi `pageSession`/`endPageSession()` + offscreen huỷ im
    lặng) và highlight/scroll cập nhật theo đoạn mới.
- **Cỡ chữ & theme popup/options**:
  - Settings dùng chung `popupFontSize` (mặc định **14 px**, clamp **12–20 px** bởi
    `clampPopupFontSize`/`POPUP_FONT_LIMITS`) và `popupTheme` (`auto`/`light`/`dark`, mặc định
    `auto`, `popupThemeOrDefault`); `resolvePopupTheme(theme, prefersDark)` chọn sáng/tối, với
    `auto` theo `prefers-color-scheme` (`matchMedia('(prefers-color-scheme: dark)')`, cập nhật
    live khi hệ điều hành đổi theme). Cả hai khóa nằm trong `DEFAULTS`, được validate/import/export
    và migrate bởi `lib/settings.js`.
  - **Popup** (`popup.html`/`popup.js`): card *Giao diện popup* có slider `#popupFontSize`
    (12–20, step 1) + `#valPopupFontSize` và select `#popupTheme`; `applyPopupAppearance()` ghi
    CSS variable `--popup-font-size` lên `<html>` và `data-theme="light|dark"`, lưu ngay vào
    `chrome.storage.sync`; `storage.onChanged` đồng bộ từ options/import.
  - **Options** (`options.html`/`options.js`): card *Giao diện popup* dùng chung hai khóa, lưu
    ngay và áp dụng theme cho cả trang Cài đặt (`applyOptionsAppearance()` → `data-theme`); bảng
    màu light/dark bằng CSS variables với độ tương phản chữ ≥ 4.5:1 (`--text`/`--muted`/`--accent`
    trên `--bg`). Tùy chọn font/theme được thêm vào schema import/export/reset như mọi settings khác.
- **Kiểm thử**: `tests/accessibility.test.js` phủ clamp/validate/import/export/migrate của
  `popupFontSize`/`popupTheme`, `resolvePopupTheme` + contrast CSS của popup/options, helper
  click/caret/selection trong block `[article-helpers]` (kèm parity với `lib/article.js`),
  static pins cho click-to-read/read-from-cursor/popup/options/README; full `npm test` xanh.

## Đọc nhanh: click đúp câu/đoạn văn (TEXT2SPEAK-22)

- **Click đúp vào câu/đoạn** (khi extension bật): listener `dblclick` trên `document` (`onDoubleClick`)
  tự bôi đen cả câu chứa vị trí click bằng `sentenceBoundsAt()` (cắt theo dấu kết câu `.!?…`,
  không tách nhầm số thập phân như `3.14`, gồm cả dấu đóng ngoặc/kép) rồi gọi `showReadButton()`
  để hiện nút **Đọc** như thao tác bôi đen thường.
- **Cả đoạn văn**: nếu đoạn không có dấu kết câu (hoặc câu chiếm trọn đoạn) thì toàn bộ đoạn được
  bôi đen; `textOffsetForPosition()`/`textPositionAtOffset()`/`textRangePositionsAtSpan()` dựng
  `Range` xuyên nhiều text node/inline; `applyRangeSelection()` đặt `window.getSelection()`
  (`removeAllRanges` + `addRange`).
- **Không đổi cách đọc**: `onDoubleClick` không tự gọi `startReading()`/`startPageReading()`/
  `tts/speak` — chỉ bôi đen và hiện nút đọc. Click-to-read khi đang đọc trang (`onPageClick`),
  đọc từ con trỏ (`readFromCursor`) và luồng bôi đen → **Đọc** giữ nguyên. Click đúp vào
  link/form control (`isInteractiveClickTarget`), nút nổi của extension hoặc khi extension tắt
  thì giữ hành vi mặc định của trình duyệt.
- **Kiểm thử**: `tests/double-click.test.js` phủ `sentenceBoundsAt()`/offset helpers + parity
  block `[article-helpers]` với `lib/article.js` + static pins cho `dblclick`/`onDoubleClick`/
  Selection API/không auto-read; full `npm test` xanh.

## Lịch sử engine

Bản 3.1.0 thay engine Piper/VITS WASM (một giọng Việt, tải model vào OPFS) bằng **native
messaging host** dùng đúng stack VieNeu v3 Turbo của người dùng: 25 giọng, 48 kHz, model
nạp một lần. Toàn bộ mã Piper (`lib/piper/`, `vendor/ort/`, `vendor/piper/`,
`docs/why-piper.html`) và UI tải giọng/tiến trình tải đã được **xoá** khỏi repo và khỏi
manifest; lịch sử vẫn nằm trong git. Lý do đổi: xem `docs/why-vieneu.md`.

## Quyền riêng tư

Không thu thập dữ liệu, không analytics. Văn bản được xử lý cục bộ trong extension và
native host. Không có kết nối mạng nào ở runtime (model đã có sẵn trên đĩa).

## Giấy phép

Mã nguồn: Apache-2.0 (xem `LICENSE`). Model VieNeu và 25 giọng là bản sao cục bộ của
người dùng, **không** được đóng gói hoặc phân phối lại trong repo này; host chỉ dùng,
không vô hiệu hoá cổng cấp phép `ALLOW_NONCOMMERCIAL`.
