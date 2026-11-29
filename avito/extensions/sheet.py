"""Контактные листы для визуального поиска: items.json → sheetN.jpg с номерами.
Запуск: python3 sheet.py <dir>  (в dir лежит items.json, туда же пишутся листы и indexed.json)
"""
import io, json, os, sys, urllib.request, concurrent.futures as cf
from PIL import Image, ImageDraw, ImageFont

d = sys.argv[1]
items = [i for i in json.load(open(os.path.join(d, 'items.json'))) if i.get('img')]


def fetch(it):
    try:
        req = urllib.request.Request(it['img'], headers={'User-Agent': 'Mozilla/5.0'})
        return Image.open(io.BytesIO(urllib.request.urlopen(req, timeout=15).read())).convert('RGB')
    except Exception:
        return None


with cf.ThreadPoolExecutor(16) as ex:
    imgs = list(ex.map(fetch, items))
ok = [(n, it, im) for n, (it, im) in enumerate(zip(items, imgs)) if im]
json.dump([{**it, 'n': n} for n, it, _ in ok], open(os.path.join(d, 'indexed.json'), 'w'), ensure_ascii=False)

W, H, C, R = 260, 195, 6, 5
try:
    font = ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial Bold.ttf', 24)
except OSError:
    font = ImageFont.load_default()
sheets = []
for s in range(0, len(ok), C * R):
    sheet = Image.new('RGB', (W * C, H * R), 'white')
    dr = ImageDraw.Draw(sheet)
    for k, (n, it, im) in enumerate(ok[s:s + C * R]):
        im.thumbnail((W - 4, H - 4))
        x, y = (k % C) * W, (k // C) * H
        sheet.paste(im, (x + 2, y + 2))
        dr.rectangle([x + 2, y + 2, x + 50, y + 30], fill='black')
        dr.text((x + 5, y + 3), str(n), fill='yellow', font=font)
    path = os.path.join(d, f'sheet{len(sheets)}.jpg')
    sheet.save(path, quality=70)
    sheets.append(path)
print(json.dumps({'count': len(ok), 'sheets': sheets}))
