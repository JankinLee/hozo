from PIL import Image, ImageDraw, ImageFont

SIZE = 256
img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
d = ImageDraw.Draw(img)
d.rounded_rectangle([8, 8, SIZE - 8, SIZE - 8], radius=56, fill=(18, 21, 28, 255), outline=(61, 220, 151, 255), width=8)
d.ellipse([176, 48, 212, 84], fill=(61, 220, 151, 255))
font = ImageFont.truetype("C:/Windows/Fonts/segoeuib.ttf", 150)
d.text((38, 74), "h", font=font, fill=(240, 244, 250, 255))
img.save("build/icon.png")
img.save("build/icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print("icon written")
