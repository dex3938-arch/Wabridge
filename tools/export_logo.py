"""Export every logo / icon size from a transparent master PNG.
python3 tools/export_logo.py raw-images/logo-master-deep.png"""
import os, sys
from PIL import Image, ImageFilter

master = Image.open(sys.argv[1]).convert('RGBA')
ROOT = os.path.join(os.path.dirname(__file__), '..', 'src')
IMG, STATIC = os.path.join(ROOT, 'assets', 'img'), os.path.join(ROOT, 'static')

def sized(s):
    r = master.resize((s, s), Image.Resampling.LANCZOS)
    return r.filter(ImageFilter.UnsharpMask(radius=0.6, percent=60, threshold=2)) if s <= 128 else r

for s in (96, 128, 192):
    sized(s).save(os.path.join(IMG, f'logo-{s}.webp'), quality=92)
for s in (96, 192, 512):
    sized(s).save(os.path.join(IMG, f'logo-{s}.png'), optimize=True)
bg = Image.new('RGBA', (180, 180), (242, 250, 245, 255))
bg.alpha_composite(sized(168), (6, 8))
bg.convert('RGB').save(os.path.join(STATIC, 'apple-touch-icon.png'), optimize=True)
sized(32).save(os.path.join(STATIC, 'favicon-32.png'), optimize=True)
sized(48).save(os.path.join(STATIC, 'favicon.ico'), sizes=[(16, 16), (32, 32), (48, 48)])
print('exported')
