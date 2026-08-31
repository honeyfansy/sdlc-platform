/**
 * @dlc/toolkit 行为单测：
 *   - add / list（全部 + 按 layer / maturity 过滤 + 重复 id 抛错）
 *   - promote 升档（draft→validated→standard；双团队验证门槛：≥2 次 validated 记录才能升 standard；
 *     拒绝降档/跳档/无效目标）
 *   - exportMarkdown（4 层章节 + 产物元信息头 + 资产字段）
 */
import { describe, expect, it } from 'vitest';
import type { ToolkitAsset } from './index.js';
import {
  InMemoryToolkit,
  LAYER_LABEL,
  MATURITY_LABEL,
  TOOLKIT_LAYERS,
} from './index.js';

function makeAsset(over: Partial<ToolkitAsset> = {}): ToolkitAsset {
  return {
    id: 'asset-1',
    layer: 'manual',
    maturity: 'draft',
    title: 'SDLC 试点手册',
    content: '手册正文',
    version: 'v1.0.0',
    ...over,
  };
}

describe('InMemoryToolkit add / list', () => {
  it('add 后 list 返回全部资产', () => {
    const tk = new InMemoryToolkit();
    tk.add(makeAsset({ id: 'a1', layer: 'manual' }));
    tk.add(makeAsset({ id: 'a2', layer: 'template', maturity: 'validated' }));
    tk.add(makeAsset({ id: 'a3', layer: 'rule', maturity: 'standard' }));

    expect(tk.list().map((a) => a.id)).toEqual(['a1', 'a2', 'a3']);
  });

  it('list 按 layer 过滤', () => {
    const tk = new InMemoryToolkit();
    tk.add(makeAsset({ id: 'a1', layer: 'manual' }));
    tk.add(makeAsset({ id: 'a2', layer: 'template' }));
    tk.add(makeAsset({ id: 'a3', layer: 'experience' }));

    expect(tk.list({ layer: 'template' }).map((a) => a.id)).toEqual(['a2']);
    expect(tk.list({ layer: 'manual' }).map((a) => a.id)).toEqual(['a1']);
  });

  it('list 按 maturity 过滤', () => {
    const tk = new InMemoryToolkit();
    tk.add(makeAsset({ id: 'a1', maturity: 'draft' }));
    tk.add(makeAsset({ id: 'a2', maturity: 'validated' }));
    tk.add(makeAsset({ id: 'a3', maturity: 'standard' }));

    expect(tk.list({ maturity: 'validated' }).map((a) => a.id)).toEqual(['a2']);
    expect(tk.list({ maturity: 'standard' }).map((a) => a.id)).toEqual(['a3']);
  });

  it('list 组合过滤（layer + maturity）', () => {
    const tk = new InMemoryToolkit();
    tk.add(makeAsset({ id: 'a1', layer: 'manual', maturity: 'draft' }));
    tk.add(makeAsset({ id: 'a2', layer: 'manual', maturity: 'standard' }));
    tk.add(makeAsset({ id: 'a3', layer: 'rule', maturity: 'standard' }));

    expect(tk.list({ layer: 'manual', maturity: 'standard' }).map((a) => a.id)).toEqual(['a2']);
  });

  it('重复 id add 抛错', () => {
    const tk = new InMemoryToolkit();
    tk.add(makeAsset({ id: 'a1' }));
    expect(() => tk.add(makeAsset({ id: 'a1' }))).toThrow(/id 已存在/);
  });
});

describe('InMemoryToolkit promote 升档', () => {
  it('draft → validated → standard（双团队验证后）', () => {
    const tk = new InMemoryToolkit();
    tk.add(makeAsset({ id: 'a1', maturity: 'draft' }));

    // 团队 1 验证：draft → validated
    tk.promote('a1', 'validated');
    expect(tk.list({ maturity: 'validated' }).map((a) => a.id)).toEqual(['a1']);
    expect(tk.list({ maturity: 'draft' })).toEqual([]);

    // 单团队验证不够：升 standard 被拒
    expect(() => tk.promote('a1', 'standard')).toThrow(/双团队验证/);

    // 团队 2 验证：重复 promote 到 validated 记第二条记录
    tk.promote('a1', 'validated');

    // 双团队验证齐 → 升 standard
    tk.promote('a1', 'standard');
    expect(tk.list({ maturity: 'standard' }).map((a) => a.id)).toEqual(['a1']);
  });

  it('升档不允许跳档（draft → standard 被拒）', () => {
    const tk = new InMemoryToolkit();
    tk.add(makeAsset({ id: 'a1', maturity: 'draft' }));

    expect(() => tk.promote('a1', 'standard')).toThrow(/只能从 validated 升 standard/);
  });

  it('升档不允许降档（validated → draft 被拒）', () => {
    const tk = new InMemoryToolkit();
    tk.add(makeAsset({ id: 'a1', maturity: 'validated' }));

    expect(() => tk.promote('a1', 'draft')).toThrow(/不允许降档/);
  });

  it('standard 不可再升档（standard → standard 被拒）', () => {
    const tk = new InMemoryToolkit();
    tk.add(makeAsset({ id: 'a1', maturity: 'standard' }));

    expect(() => tk.promote('a1', 'standard')).toThrow(/已是最高档 standard/);
  });

  it('promote 不存在的资产抛错', () => {
    const tk = new InMemoryToolkit();
    expect(() => tk.promote('missing', 'validated')).toThrow(/资产不存在/);
  });
});

describe('InMemoryToolkit exportMarkdown', () => {
  it('导出 4 层工具包 markdown：元信息头 + 4 层章节 + 资产字段', () => {
    const tk = new InMemoryToolkit();
    tk.add(makeAsset({ id: 'm1', layer: 'manual', maturity: 'standard', title: '试点手册', content: '手册正文' }));
    tk.add(makeAsset({ id: 't1', layer: 'template', maturity: 'validated', title: '评审模板', content: '模板正文' }));
    tk.add(makeAsset({ id: 'r1', layer: 'rule', maturity: 'draft', title: '门禁规则', content: '规则正文' }));
    tk.add(makeAsset({ id: 'e1', layer: 'experience', maturity: 'draft', title: '踩坑经验', content: '经验正文' }));

    const md = tk.exportMarkdown();

    // 产物元信息头（契约 #5）：前 3 行 type / stage / generated_at
    const lines = md.split('\n');
    expect(lines[0]).toBe('type: doc');
    expect(lines[1]).toBe('stage: toolkit');
    expect(lines[2]).toMatch(/^generated_at: /);
    expect(md).toContain('contractVersion: v1');

    // 主标题 + 4 层章节（含中文标签）
    expect(md).toContain('# 工具包 v1（4 层：手册/模板/规则/经验）');
    for (const layer of TOOLKIT_LAYERS) {
      expect(md).toContain(`## ${LAYER_LABEL[layer]}（${layer}）`);
    }

    // 资产字段：标题 + 成熟度（中文标签）+ 版本 + 内容
    expect(md).toContain('### 试点手册');
    expect(md).toContain(`- 成熟度: ${MATURITY_LABEL.standard}（standard）`);
    expect(md).toContain('- 版本: v1.0.0');
    expect(md).toContain('手册正文');
    expect(md).toContain('### 评审模板');
    expect(md).toContain('### 门禁规则');
    expect(md).toContain('### 踩坑经验');
  });

  it('空工具包导出：4 层章节均为空占位', () => {
    const tk = new InMemoryToolkit();
    const md = tk.exportMarkdown();
    expect(md).toContain('（无资产）');
    expect(md.split('## ').length - 1).toBe(TOOLKIT_LAYERS.length);
  });
});
