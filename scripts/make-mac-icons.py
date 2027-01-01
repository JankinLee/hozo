from PIL import Image, ImageDraw, ImageFont
ROOT = r'F:\Project\hozo-public'
FONT = 'C:/Windows/Fonts/segoeuib.ttf'
def make_icon(size):
    s = size / 256.0
    img = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([round(8*s), round(8*s), round((256-8)*s), round((256-8)*s)], radius=round(56*s), fill=(18, 21, 28, 255), outline=(61, 220, 151, 255), width=max(1, round(8*s)))
    d.ellipse([round(176*s), round(48*s), round(212*s), round(84*s)], fill=(61, 220, 151, 255))
    font = ImageFont.truetype(FONT, round(150*s))
    d.text((round(38*s), round(74*s)), 'h', font=font, fill=(240, 244, 250, 255))
    return img
def glyph_mask(size):
    big = size * 4
    canvas = Image.new('RGBA', (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(canvas)
    font = ImageFont.truetype(FONT, round(big * 0.86))
    bbox = d.textbbox((0, 0), 'h', font=font)
    w = bbox[2] - bbox[0]; h = bbox[3] - bbox[1]
    d.text(((big - w) / 2 - bbox[0], (big - h) / 2 - bbox[1]), 'h', font=font, fill=(0, 0, 0, 255))
    return canvas.resize((size, size), Image.LANCZOS)
make_icon(1024).save(ROOT + r'\build\icon.icns', format='ICNS', sizes=[(16,16),(32,32),(64,64),(128,128),(256,256),(512,512),(1024,1024)])
glyph_mask(16).save(ROOT + r'\build\trayTemplate.png')
glyph_mask(32).save(ROOT + r'\build\trayTemplate@2x.png')
# preview composites for visual verification only
for bg, name in [((255,255,255,255), 'light'), ((28,31,38,255), 'dark')]:
    pv = Image.new('RGBA', (120, 40), bg)
    for i, sz in enumerate((16, 32)):
        g = glyph_mask(sz)
        if bg[0] < 100:
            p = Image.new('RGBA', g.size, (255,255,255,0)); p.putalpha(g.getchannel('A')); g = p
        pv.alpha_composite(g, (20 + i * 40, (40 - sz)//2))
    pv.save(r'C:\Users\Zz\AppData\Local\Temp\hozo-tray-preview-' + name + '.png')
print('mac icon assets written')