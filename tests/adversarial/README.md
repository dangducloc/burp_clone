# Adversarial test servers

Local servers used in integration tests to attack the tool itself (PLAN.md, "Testing and Lab"). Each returns deliberately hostile content; the proxy/UI/agent must survive all of them.

Planned servers:

- XSS payloads targeting the tool's UI (event handlers, `innerHTML` traps, CSP-probing)
- Prompt injection targeting the agent, including markdown image/link exfiltration attempts
- Enormous bodies (exceeding inline threshold and blob caps)
- gzip/deflate/br decompression bombs
- Broken chunked encoding, oversized chunk sizes
- Slow-hanging connections (slowloris-style), stalls mid-body
- Redirect loops, redirect chains across hosts
- WebSocket upgrade then immediate close / garbled frames
- TLS handshake failures, client-cert requests
