# TEXT2SPEAK-17 — Host version handshake + cảnh báo host cũ + script update-host.ps1 một lệnh

- Stage: intake
- Role: coder
- Lane: impl
- Priority: P1
- Type: feature
- Branch: n/a
- Requirement rev: 1
- Spec: n/a
- Ticket: n/a
- Touch: host/host.py, host/tts_engine.py, host/README.md, docs/native-host.md, docs/native-host-packaging.md, background.js, offscreen.js, popup.html, popup.js, lib/constants.js, scripts/update-host.ps1, README.md

## Description

Phát hiện host lệch phiên bản/cũ và tự động hoá cập nhật: host báo version/build, extension cảnh báo khi host cũ, thêm script update-host.ps1 cài lại host + kill host cũ + smoke trong một lệnh.

## Requirements

Phát hiện host lệch phiên bản/cũ và tự động hoá cập nhật: host báo version/build, extension cảnh báo khi host cũ, thêm script update-host.ps1 cài lại host + kill host cũ + smoke trong một lệnh.

## Yêu cầu
- Host (host/host.py + tts_engine.py): thêm version/build vào frame status/hello (vd host_version=HOST_VERSION, protocol hiện có giữ nguyên); không phá client cũ/không lỗi nếu thiếu field.
- Extension: parse/lưu host version; so với MIN_HOST_VERSION/expected trong lib/constants.js; nếu host thiếu version hoặc cũ hơn → popup hiển thị rõ version host/mong đợi + banner/badge 'Host cũ — cần cập nhật' + toast/notice lần đọc (không chặn đọc, không spam mỗi câu); hiển thị host/model status trong popup; tests version compare/parse frame + popup/background.
- scripts/update-host.ps1 (repo): một lệnh idempotent: đọc PythonPath/ModelDir/VoicesFile từ host/launcher.cmd hiện có hoặc tham số/env → chạy host/install.ps1 (copy host mới + sinh launcher) → kill đúng tiến trình host python của ReadAloudLite (theo command line ReadAloudLite\host\host.py) → chạy host/_smoke.py → báo kết quả; không cần admin, không kill python lạ, không in secrets; hỗ trợ -WhatIf/-NoKill nếu hợp lý; test syntax/dry-run.
- Docs native-host.md/native-host-packaging/README: hướng dẫn update-host.ps1 + giải thích reboot không cần chạy tay (host tự spawn), chỉ reinstall khi code host đổi; full npm test xanh.

## Technical notes

HOST_VERSION exists in host.py log line; include in status frames. update-host.ps1 must not hardcode this machine paths; parse launcher.cmd defaults or honor params/env. Check host.log for smoke output.

## Acceptance

- [ ] Host status trả version/build; extension parse/lưu, phát hiện host cũ/thiếu version; popup hiển thị version + cảnh báo; toast không spam; tests.
- [ ] scripts/update-host.ps1 chạy một lệnh: install + kill host cũ đúng + smoke, idempotent, không admin/secrets; docs hướng dẫn; test/dry-run rõ.
- [ ] Full npm test xanh; tương thích ngược protocol host cũ.
- [ ] README/docs cập nhật quy trình upgrade rõ ràng.
