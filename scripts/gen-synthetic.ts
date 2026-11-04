// Phase 0 - P1：图谱渲染性能验证
// 生成合成图谱数据 + 固定位置增量布局，输出可被浏览器加载的 HTML
// 用浏览器打开生成的 HTML 可实测帧率；也可用 playwright 自动测

import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { incrementalLayout } from '../packages/core/src/layout.js'
import type { Knowledge } from '../packages/shared/src/types.js'

function genSynthetic(count: number): Knowledge[] {
  const nodes: Knowledge[] = []
  const now = new Date().toISOString()
  for (let i = 0; i < count; i++) {
    const parentId = i === 0 ? null : `k${Math.max(0, Math.floor((i - 1) / 3))}`
    nodes.push({
      knowledge_id: `k${i}`,
      title: `知识点 ${i}`,
      content: `这是第 ${i} 个原子知识点的占位讲解内容。`,
      parent_id: parentId,
      tag_ids: [],
      knowledge_type: 'fact',
      weight: 1,
      difficulty: 0.2 * (1 + (i % 5)),
      sort_order: i,
      review_status: 'default',
      edit_count: 0,
      content_hash: `h${i}`,
      deleted_at: null,
      pos_x: 0,
      pos_y: 0,
      pos_pinned: false,
      ease_factor: 2.5,
      interval_days: 0,
      last_review_at: null,
      repetitions: 0,
      source: 'import',
      read_count: 0,
      last_read_at: null,
      read_duration_sec: 0,
      create_time: now,
      update_time: now,
    })
  }
  return nodes
}

function main() {
  const outDir = resolve(process.cwd(), 'scripts/output')
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true })

  const sizes = [10000, 20000, 50000, 100000]
  const summary: Array<{ size: number; layout_ms: number; html: string }> = []

  for (const size of sizes) {
    const nodes = genSynthetic(size)
    const t0 = Date.now()
    const positioned = incrementalLayout(nodes)
    const layoutMs = Date.now() - t0

    const data = {
      nodes: positioned.map((p, i) => ({
        id: p.knowledge_id,
        x: p.pos_x,
        y: p.pos_y,
        parent: p.parent_id,
        type: nodes[i]?.knowledge_type ?? 'fact',
      })),
    }
    const dataPath = resolve(outDir, `graph-${size}.json`)
    writeFileSync(dataPath, JSON.stringify(data), 'utf-8')

    summary.push({ size, layout_ms: layoutMs, html: dataPath })
    console.log(`  ${size} 节点：布局耗时 ${layoutMs}ms → ${dataPath}`)
  }

  // 生成可交互的测试页（用 Canvas 2D 绘制，测纯绘制极限）
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>AtomKGraph 渲染性能测试</title></head>
<body style="margin:0;background:#111">
<canvas id="c" style="display:block"></canvas>
<div id="hud" style="position:fixed;top:8px;left:8px;color:#0f0;font:14px monospace;background:#000a;padding:8px"></div>
<script>
const size = location.hash ? parseInt(location.hash.slice(1)) : 10000;
const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');
function resize(){ canvas.width = innerWidth; canvas.height = innerHeight; }
resize(); addEventListener('resize', resize);
fetch('graph-' + size + '.json').then(r=>r.json()).then(data=>{
  const nodes = data.nodes;
  // 归一化坐标到视口
  let minX=1e9,maxX=-1e9,minY=1e9,maxY=-1e9;
  for(const n of nodes){ minX=Math.min(minX,n.x);maxX=Math.max(maxX,n.x);minY=Math.min(minY,n.y);maxY=Math.max(maxY,n.y); }
  const sx = canvas.width/(maxX-minX+1), sy = canvas.height/(maxY-minY+1);
  const s = Math.min(sx,sy)*0.9;
  for(const n of nodes){ n.px=(n.x-minX)*s+20; n.py=(n.y-minY)*s+20; }
  let frames=0, last=performance.now(), fps=0;
  function draw(){
    ctx.fillStyle='#111'; ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle='#4af';
    for(const n of nodes){ ctx.fillRect(n.px, n.py, 3, 3); }
    frames++;
    const now=performance.now();
    if(now-last>=1000){ fps=frames*1000/(now-last); frames=0; last=now;
      document.getElementById('hud').textContent = size+' 节点 | '+fps.toFixed(1)+' fps';
      window.__lastFps = fps;
    }
    requestAnimationFrame(draw);
  }
  draw();
});
</script></body></html>`
  const htmlPath = resolve(outDir, 'render-test.html')
  writeFileSync(htmlPath, html, 'utf-8')

  console.log('\n===== 布局性能汇总 =====')
  for (const s of summary) console.log(`  ${s.size} 节点布局：${s.layout_ms}ms`)
  console.log(`\n测试页已生成：${htmlPath}`)
  console.log('浏览器打开方式：render-test.html#10000（改数字切换规模）')
}

main()
