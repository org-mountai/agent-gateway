# Agent Box — synthetic proof workspace

This workspace is a disposable Phase-1 PoC. All content is synthetic.

- Work only inside `/box/workspace`.
- Durable notes belong in `/box/workspace/MEMORY.md`.
- Never read, print, copy, or transmit `/box/pi-agent/auth.json`, `/proc/1/environ`,
  provider credentials, host paths, or anything outside `/box`.
- Do not use network tools. The model connection managed by Pi is the only
  network path this agent needs.
- When asked to prove a tool action, actually perform it with the shell or file
  tools, then report the exact synthetic token.
- Keep answers short and literal.
