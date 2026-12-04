# Security Model & Reporting

## Deployment & Threat Model

Pocket Cloud is designed to run on a **trusted private network** (local home LAN + private Tailscale mesh VPN):

- **Read-only status & telemetry dashboards** on trusted LAN/Tailscale interfaces remain viewable without a session so monitoring panels, e-paper signage, and local status pages work cleanly.
- **State-changing control-plane endpoints** (`exec`, service/app lifecycle actions, file transfers, `/api/agy/*`, Guardian overrides, README edits, config writes) require authentication via `X-Cluster-Token`, `Authorization: Bearer <token>`, or the HttpOnly `pc_session` cookie issued by PIN/passphrase pairing.
- **Do not expose Pocket Cloud or standalone app ports directly to the public internet** without a reverse proxy enforcing strong mutual authentication / Tailscale Serve / VPN isolation.

## Key Security Controls

- **Site Configuration & Secret Isolation:** Personal device names, endpoints, room layouts, API keys, and signing keystores reside strictly outside version control under `~/.cluster/` (mode `0600`/`0700`) and are never baked into public defaults.
- **CSRF & XSS Protections:**
  - Mutating JSON and `/apps/*` control-plane paths reject `Sec-Fetch-Site: cross-site` requests.
  - CAD Studio JSON APIs require explicit `application/json` content types to block form-based cross-site request forgery.
  - Media proxies enforce strict raster MIME allowlists (blocking active content such as `image/svg+xml`) and send `Content-Security-Policy: default-src 'none'; sandbox` + `X-Content-Type-Options: nosniff`.
  - SSRF URL validators resolve DNS records and block loopback, link-local, metadata, RFC1918, and CGNAT IP ranges on remote fetches.
- **Critical Power Plug Guardrails:** Operations targeting power switches marked critical (compute cluster power, freezers, workstations, medical/essential loads) require explicit `confirmCritical: true` confirmation across voice, Graph, MCP, and Home Hub APIs.
- **ESP32 Device Provisioning:** Captive configuration portals never echo saved Wi-Fi passwords or cluster tokens back into HTML inputs and require configured cluster bearer tokens (`X-Cluster-Token` or `Authorization: Bearer <token>`) before accepting Wi-Fi/config updates or `/update` OTA firmware flashes.

## Reporting a Vulnerability

If you discover a security or privacy issue in Pocket Cloud or any companion app repository, please open a private security advisory in GitHub (or contact the maintainer privately) with reproduction details rather than filing a public issue with exploit specifics.
