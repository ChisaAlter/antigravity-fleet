---
name: make-a-page
description: Build a document page or dashboard (report, memo, spec, comparison, status page) as one self-contained HTML file or inline widget. Use whenever a person asks for a write-up, report, dashboard, or any page meant to be read and shared.
---

# Make a page

- **Self-contained HTML**: inline `<style>` and `<script>` inside one `.html` file; zero external CDN links or build steps; keep embedded reports `<= 512 KiB`.
- **Theme-aware & readable**: use host CSS variables with safe fallbacks (`--background`, `--card`, `--foreground`, `--muted-foreground`, `--border`, `--primary`, `--success`, `--warning`, `--error`), respond to `[data-theme="dark"]` and `prefers-color-scheme`, use system font stack, and cap main prose width at `~960px`.
- **Required structure**: title, date/author line, structured body, and a generated-by footer.
- **Delivery**:
  - Lightweight interactive widget (`<= ~150` lines): emit inline inside a fenced ```` ```widget ```` block.
  - Full page or persistent report: save `<name>.html` inside the workspace or Captain Drive `reports/`, then embed it on a **standalone line** in your reply:
    `<agent-embed src="<file-path>"></agent-embed>`
  - Crew workers must also pass the saved `.html` path and summary via `report_to_captain` so the Captain and Artifacts panel can surface it.
