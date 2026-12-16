# TEXT2SPEAK-20 — Options page đầy đủ + import/export cấu hình + quick test textarea trong popup

- Stage: intake
- Role: coder
- Lane: impl
- Priority: P2
- Type: feature
- Branch: n/a
- Requirement rev: 1
- Spec: n/a
- Ticket: n/a
- Touch: manifest.json, options.html, options.js, popup.html, popup.js, background.js, offscreen.js, lib/constants.js, lib/settings.js, README.md

## Description

Thêm trang Options tập trung mọi cài đặt (engine/voice/rate/preload/dictionary/pause/clean/host/cache), import/export cấu hình JSON có validate, và ô dán text nghe thử nhanh trong popup.

## Requirements

Thêm trang Options tập trung mọi cài đặt (engine/voice/rate/preload/dictionary/pause/clean/host/cache), import/export cấu hình JSON có validate, và ô dán text nghe thử nhanh trong popup.

## Yêu cầu
- Options page mới (manifest options_ui/options_page, options.html/options.js): quản lý engine/voice/rate/preload/system voice, từ điển phát âm (add/edit/delete/reset), pause/smooth, clean text, theme/font (nếu có), cache (xem/xóa), trạng thái host/version; popup gọn giữ điều khiển chính + link 'Mở cài đặt'.
- Import/Export settings JSON: schema versioned, validate chặt (whitelist key, type/độ dài, dictionary rules hợp lệ), merge/reset defaults; tải file hoặc copy-paste textarea; không chấp nhận dữ liệu lạ; tests pure validate/export/import/reset/round-trip.
- Popup quick test: textarea 'Dán text để nghe thử' + nút Nghe thử/Dừng dùng pipeline speak hiện tại (không cần bôi đen tab), giữ settings; tests cho handler/UI state.
- Đồng bộ storage đúng key giữa popup/options/background/offscreen; migration settings cũ; full npm test xanh; README/docs cập nhật.

## Technical notes

Options page shares settings keys/constants; import/export excludes nothing secret (extension has no tokens) but validates shapes/size; watch chrome.storage.sync quotas.

## Acceptance

- [ ] Options page mở được, hiển thị/sửa tất cả settings + dictionary + cache/status host; popup link & vẫn chạy tính năng chính.
- [ ] Import/export JSON validate/whitelist/versioned/reset; test round-trip + dữ liệu xấu bị từ chối rõ; migration settings cũ.
- [ ] Popup dán text nghe thử hoạt động cả engine; tests; full npm test xanh; README/docs.
