"""Deep-emerald version of the 3D logo so it stands out on light backgrounds.
Keeps the white bridge, darkens and enriches only the green glass tile."""
import os, sys
import numpy as np
from PIL import Image

src = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), '..', 'raw-images', 'logo-master.png')
out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(os.path.dirname(__file__), '..', 'raw-images', 'logo-master-deep.png')
im = Image.open(src).convert('RGBA')
alpha = np.asarray(im.getchannel('A'))
hsv = np.asarray(im.convert('RGB').convert('HSV')).astype(np.float32)
h, s, v = hsv[..., 0], hsv[..., 1], hsv[..., 2]
# weight: 0 for the white bridge (low saturation), 1 for the tinted glass tile
w = np.clip((s - 22) / 45, 0, 1)
h2 = h * (1 - w) + np.clip(h + 6, 0, 255) * w           # nudge towards emerald
s2 = np.clip(s * (1 + 1.9 * w), 0, 255)
v2 = v * (1 - 0.40 * w)
rgb = Image.fromarray(np.dstack([h2, s2, v2]).astype(np.uint8), mode="HSV").convert('RGB')
res = Image.merge('RGBA', (*rgb.split(), Image.fromarray(alpha)))
res.save(out)
print('saved', out)
