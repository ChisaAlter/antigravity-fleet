---
name: make-a-page
description: Build a document page or dashboard (report, memo, spec, comparison, status page) as one self-contained HTML file. Use whenever a person asks for a write-up, report, dashboard, or any page meant to be read and shared.
---

# Make a page

- One self-contained `.html` file: inline styles and scripts, no external CDN assets, no build step.
- Dark and light readable; system font stack; max content width ~960px.
- Include: title, date/author line, the content, and a footer noting it was generated.
- Save it inside your workspace and send the path back in `message_user` (`state="final"`, `files: [{ path, title }]`).
