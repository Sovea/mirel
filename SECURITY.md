# Security Policy

## Reporting a vulnerability

Mirel operates across Electron's Main/Preload/Renderer trust boundary. If you discover a security vulnerability (such as a main-frame bypass, prototype pollution path, authorization bypass, or unintended IPC surface exposure), please **do not** open a public GitHub issue.

Instead, report it privately using GitHub Security Advisories for this repository (`https://github.com/Sovea/mirel/security/advisories/new`).

Please include:

- affected version of `@sovea/mirel` and Electron;
- clear steps or a minimal proof of concept;
- potential impact and any suggested remediation.

We aim to acknowledge reports within 48 hours and coordinate a fix before public disclosure.

## Security model

- `exposeBridge()` exposes only a fixed bridge surface and never exposes `ipcRenderer`, channel names, or Electron events.
- Main rejects requests outside the main frame. `authorize` can further restrict access. See [Access control](docs/security.md).
- Main validates envelopes, store registration, contract versions, action allowlists, and `SyncValue` boundaries independently of Preload.
- Main error stack traces are not forwarded to renderers by default.
