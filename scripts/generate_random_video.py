"""Create a small, self-contained random abstract video."""
from __future__ import annotations

import math
import random
import subprocess
import wave
from pathlib import Path

import imageio.v2 as imageio
import numpy as np
from PIL import Image, ImageDraw, ImageFilter
import imageio_ffmpeg


ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "output"
OUT.mkdir(exist_ok=True)
TMP_VIDEO = OUT / "random_dreamscape_no_audio.mp4"
TMP_AUDIO = OUT / "random_dreamscape.wav"
FINAL = OUT / "random_dreamscape.mp4"

W, H, FPS, SECONDS = 540, 960, 24, 8
random.seed(20260826)


def make_audio(path: Path) -> None:
    rate = 44100
    n = rate * SECONDS
    tones = [(220.0, 0.0), (277.18, 1.6), (329.63, 3.2), (440.0, 4.8), (329.63, 6.4)]
    samples = np.zeros(n, dtype=np.float32)
    t = np.arange(n) / rate
    for freq, start in tones:
        i0 = int(start * rate)
        length = min(int(1.4 * rate), n - i0)
        local = np.arange(length) / rate
        env = np.exp(-2.8 * local) * np.minimum(local * 10, 1.0)
        samples[i0 : i0 + length] += 0.18 * np.sin(2 * np.pi * freq * local) * env
    # subtle ambient pad
    samples += 0.025 * np.sin(2 * np.pi * 55 * t) * (0.5 + 0.5 * np.sin(2 * np.pi * t / SECONDS))
    pcm = np.int16(np.clip(samples, -1, 1) * 32767)
    with wave.open(str(path), "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(rate)
        f.writeframes(pcm.tobytes())


def make_video(path: Path) -> None:
    # Each particle follows a gentle orbit around a drifting center.
    particles = []
    for _ in range(95):
        particles.append(
            {
                "r": random.uniform(40, 430),
                "a": random.uniform(0, math.tau),
                "speed": random.uniform(-0.45, 0.45),
                "size": random.uniform(1.0, 4.5),
                "hue": random.choice([(90, 180, 255), (185, 90, 255), (80, 240, 220), (255, 130, 180)]),
            }
        )
    writer = imageio.get_writer(str(path), fps=FPS, codec="libx264", quality=8, pixelformat="yuv420p")
    try:
        for frame in range(FPS * SECONDS):
            t = frame / FPS
            yy, xx = np.mgrid[0:H, 0:W]
            # dark indigo background with a slow color wave
            wavev = 0.5 + 0.5 * np.sin(t * 0.75 + yy / 180)
            arr = np.zeros((H, W, 3), dtype=np.uint8)
            arr[..., 0] = (7 + 13 * wavev).astype(np.uint8)
            arr[..., 1] = (7 + 8 * wavev).astype(np.uint8)
            arr[..., 2] = (26 + 25 * wavev).astype(np.uint8)
            base = Image.fromarray(arr, "RGB")
            glow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            gd = ImageDraw.Draw(glow)
            cx = W / 2 + 42 * math.sin(t * 0.55)
            cy = H / 2 + 65 * math.cos(t * 0.43)
            for p in particles:
                a = p["a"] + p["speed"] * t
                x = cx + math.cos(a) * p["r"] * (0.85 + 0.12 * math.sin(t + p["a"]))
                y = cy + math.sin(a) * p["r"] * 0.95
                r = p["size"] * (1.0 + 0.25 * math.sin(t * 2 + p["a"]))
                c = p["hue"]
                gd.ellipse((x - r, y - r, x + r, y + r), fill=(*c, 220))
            # central light pulse
            pulse = 45 + 18 * math.sin(t * 2.2)
            gd.ellipse((cx - pulse, cy - pulse, cx + pulse, cy + pulse), fill=(90, 110, 255, 42))
            glow = glow.filter(ImageFilter.GaussianBlur(12))
            composed = Image.alpha_composite(base.convert("RGBA"), glow)
            sharp = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            sd = ImageDraw.Draw(sharp)
            for p in particles:
                a = p["a"] + p["speed"] * t
                x = cx + math.cos(a) * p["r"] * (0.85 + 0.12 * math.sin(t + p["a"]))
                y = cy + math.sin(a) * p["r"] * 0.95
                r = p["size"] * 0.55
                sd.ellipse((x - r, y - r, x + r, y + r), fill=(*p["hue"], 235))
            composed = Image.alpha_composite(composed, sharp)
            writer.append_data(np.asarray(composed.convert("RGB")))
    finally:
        writer.close()


def main() -> None:
    make_audio(TMP_AUDIO)
    make_video(TMP_VIDEO)
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    subprocess.run(
        [ffmpeg, "-y", "-i", str(TMP_VIDEO), "-i", str(TMP_AUDIO), "-c:v", "copy", "-c:a", "aac", "-shortest", str(FINAL)],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    TMP_VIDEO.unlink(missing_ok=True)
    TMP_AUDIO.unlink(missing_ok=True)
    print(FINAL)


if __name__ == "__main__":
    main()
