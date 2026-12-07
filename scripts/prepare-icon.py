"""Remove the generated preview background and build a Windows multi-size icon."""

from collections import deque
from pathlib import Path

from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
PNG_PATH = ROOT / "build" / "icon.png"
ICO_PATH = ROOT / "build" / "icon.ico"


def is_preview_background(pixel: tuple[int, int, int]) -> bool:
    red, green, blue = pixel
    return min(pixel) >= 210 and max(pixel) - min(pixel) <= 18


image = Image.open(PNG_PATH).convert("RGB")
width, height = image.size
pixels = image.load()
background = bytearray(width * height)
queue: deque[tuple[int, int]] = deque()

for x in range(width):
    queue.append((x, 0))
    queue.append((x, height - 1))
for y in range(height):
    queue.append((0, y))
    queue.append((width - 1, y))

while queue:
    x, y = queue.popleft()
    index = y * width + x
    if background[index] or not is_preview_background(pixels[x, y]):
        continue
    background[index] = 1
    if x > 0:
        queue.append((x - 1, y))
    if x + 1 < width:
        queue.append((x + 1, y))
    if y > 0:
        queue.append((x, y - 1))
    if y + 1 < height:
        queue.append((x, y + 1))

result = image.convert("RGBA")
alpha = Image.new("L", (width, height), 255)
alpha.putdata([0 if value else 255 for value in background])
result.putalpha(alpha)

# A 1024 px master keeps Windows shell rendering crisp at every supported size.
master = result.resize((1024, 1024), Image.Resampling.LANCZOS)
master.save(PNG_PATH, optimize=True)
master.save(ICO_PATH, sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print(f"prepared {PNG_PATH.name} and {ICO_PATH.name}")
