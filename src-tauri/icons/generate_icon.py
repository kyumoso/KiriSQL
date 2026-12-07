# KiriSQL アプリアイコン
# 白っぽい桐板（柾目）の背景に、従来の3本バー（濃紺・藍・濃紺）
# python3 generate_icon.py → icon-source.svg
# PNG化: rsvg-convert -w 1024 -h 1024 icon-source.svg -o icon.png → npx tauri icon icon.png
import random

X0, Y0, S, RX = 100, 100, 824, 185

# 柾目: 不規則な間隔の細い木目線。約 25% は少し濃い線
random.seed(5)
grain = []
x = X0 - 4
while x < X0 + S + 4:
    dark = random.random() < 0.25
    w = random.uniform(1.4, 2.6) if dark else random.uniform(0.6, 1.4)
    op = random.uniform(0.14, 0.22) if dark else random.uniform(0.06, 0.12)
    wob = random.uniform(-6, 6)
    col = "#94806a" if dark else "#a8977e"
    grain.append(f'<path d="M{x:.1f},{Y0} C{x+wob:.1f},{Y0+280} {x-wob:.1f},{Y0+560} {x+wob*0.6:.1f},{Y0+S}" '
                 f'stroke="{col}" stroke-opacity="{op:.2f}" stroke-width="{w:.2f}" fill="none"/>')
    x += random.uniform(4, 11)

bars = [(260, 280, 504, "#2a3140"), (260, 465, 394, "#2c4a7a"), (260, 650, 504, "#2a3140")]
bar_svg = "".join(f'<rect x="{bx}" y="{by}" width="{bw}" height="94" rx="28" fill="{c}"/>' for bx, by, bw, c in bars)

svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
<defs>
<linearGradient id="board" x1="0" y1="0" x2="1" y2="1">
<stop offset="0" stop-color="#f6f1e8"/><stop offset="0.55" stop-color="#efe8db"/><stop offset="1" stop-color="#e6ddcc"/>
</linearGradient>
<filter id="fiber" x="0" y="0" width="100%" height="100%">
<feTurbulence type="fractalNoise" baseFrequency="0.09 0.004" numOctaves="3" seed="4"/>
<feColorMatrix type="matrix" values="0 0 0 0 0.55  0 0 0 0 0.48  0 0 0 0 0.40  0 0 0 0.8 -0.36"/>
</filter>
<clipPath id="sq"><rect x="{X0}" y="{Y0}" width="{S}" height="{S}" rx="{RX}"/></clipPath>
</defs>
<rect x="{X0}" y="{Y0}" width="{S}" height="{S}" rx="{RX}" fill="url(#board)"/>
<g clip-path="url(#sq)"><rect x="{X0}" y="{Y0}" width="{S}" height="{S}" filter="url(#fiber)"/>{"".join(grain)}</g>
<rect x="{X0+2}" y="{Y0+2}" width="{S-4}" height="{S-4}" rx="{RX-2}" fill="none" stroke="#d4c8b4" stroke-width="4"/>
{bar_svg}
</svg>'''
open("icon-source.svg", "w").write(svg)
