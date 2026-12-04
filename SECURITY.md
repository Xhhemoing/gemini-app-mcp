# Security Policy

## Architecture & Security Boundaries

`gemini-app-mcp` is designed for **strictly local, single-user** operation:

1. **Loopback-Only Bridge (`127.0.0.1`)**:
   - The local WebSocket bridge binds exclusively to `127.0.0.1`.
   - Incoming HTTP upgrade requests validate `Host` (`127.0.0.1` / `localhost`) and `Origin` (`chrome-extension://...`) to mitigate Cross-Site WebSocket Hijacking (CSWSH).
   - Every connection requires a mutual **HMAC-SHA256** challenge-response handshake using a locally generated 256-bit secret stored in your OS user-data directory (`bridge.json`, mode `0600` on POSIX) and mirrored to the gitignored `extension/local-config.json`.
2. **Minimal Chrome MV3 Permissions**:
   - Permissions are restricted to `tabs`, `scripting`, `storage`, and `alarms`.
   - `cookies`, `<all_urls>`, `debugger`, `activeTab`, and `webRequest` are explicitly forbidden and enforced statically by `npm run check`.
3. **Upload Secret & Symlink Protection**:
   - Both single-file uploads and packed directory uploads reject symlinks (`fs.lstat`) and block sensitive filenames including `.env*`, `.envrc`, `.npmrc`, `.pypirc`, `.netrc`, `bridge.json`, `local-config.json`, `auth.json`, `*.pem`, `*.key`, `*secret*`, `*credential*`, and `*cookie*`.
4. **No Auth / Anti-Bot Bypass**:
   - The bridge never attempts to solve CAPTCHAs, automate login flows, or bypass rate limits. Any Google authentication or verification gate immediately halts the turn and returns `needs_login` or `needs_human_verification`.

## Reporting a Vulnerability

If you discover a security issue (such as a CSWSH bypass, secret upload leak, or path traversal), please open a private security advisory on GitHub rather than posting exploit details in a public issue. Include reproduction steps and the version reported by `gemini_status`.
