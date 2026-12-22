# Custom fonts

Drop your `.ttf` and `.otf` font files into this folder. Clipper_Aplication scans
this directory dynamically (via `GET /api/fonts`) and uses it as FFmpeg's
`fontsdir` when burning `.ass` subtitles, so any font placed here works without
installing it system-wide.

Notes:

- Use the font's real **family name** (for example `Montserrat ExtraBold`), not
  the file name. The font picker lists both so you can double-check.
- Variable fonts and fonts with unusual internal names may not resolve; prefer
  static `.ttf`/`.otf` files.
- Font files are ignored by git (only this README and `.gitkeep` are committed).
- After adding fonts, press the refresh button in the style panel (or reload the
  page) to see them in the dropdown.
