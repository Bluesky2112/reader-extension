# TEXT2SPEAK-6 — Portable native-host install (no hardcoded dev paths)

- Stage: done
- Role: coder
- Lane: impl
- Priority: P1
- Type: bug
- Branch: n/a
- Requirement rev: 1
- Spec: docs/native-host-packaging.md
- Ticket: n/a
- Touch: host/install.ps1, host/uninstall.ps1, host/launcher.cmd, docs/native-host-packaging.md, .gitignore, host/README.md, host/_smoke.py

## Requirements

host/install.ps1 defaults / to F:\\source\\reup\\... and host/launcher.cmd is committed with those absolute dev paths, so installing on another machine fails. Make the installer portable: no hardcoded defaults (params empty -> auto-detect or fail with clear instructions); derive paths from the script location; generate launcher.cmd at install time from the resolved paths; ship launcher.cmd as a template/example or gitignore the generated one; voices default stays %APPDATA%\\CVSS\\voices\\voices.json; model default can be %LOCALAPPDATA%\\ReadAloudLite\\models; update docs/native-host-packaging.md install section and the extension test that asserts host/launcher.cmd exists.

## Acceptance

- [x] install.ps1 has no hardcoded dev paths
- [x] launcher generated at install; repo ships template/ignored
- [x] docs updated
- [x] npm test green
