import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Clipper — AI Auto-Clipper",
  description:
    "Turn long videos into short, caption-styled clips with highlight detection, faster-whisper captions and FFmpeg rendering.",
};

export const viewport: Viewport = {
  themeColor: "#07080c",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-ink-950 text-slate-100">{children}</body>
    </html>
  );
}
