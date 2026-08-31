/**
 * @dlc/org — 团队模板继承解析（纯函数，无副作用）。
 *
 * 模板挂载语义（团队最多两级）：
 *  - 一级团队挂一套默认模板，二级团队可覆盖成自己一套（templateRefId/Version 挂在 team 上）；
 *  - 建需求时按「二级 > 一级 > 默认」解析 flow 模板引用：优先团队自己挂的模板，
 *    其次父团队（一级）挂的，再回退默认 `dlc/default-flow`。
 *
 * templateRefId/templateRefVersion 与 Requirement.templateRefId/templateRefVersion 同形
 * （flow 的 FlowTemplate id，如 dlc/default-flow / dlc/lite），直接写入新建需求。
 */
import type { Team } from './types.js';

/** 模板引用（flow id + 版本；挂载/解析的统一形态）。 */
export interface TemplateRef {
  templateRefId: string;
  templateRefVersion: string;
}

/** 缺省回退模板引用：dlc/default-flow @ v1.0.0（与 compose 的 DEFAULT_TEMPLATE 对齐）。 */
export const DEFAULT_TEMPLATE_REF: TemplateRef = {
  templateRefId: 'dlc/default-flow',
  templateRefVersion: 'v1.0.0',
};

/**
 * 团队模板继承解析：二级 > 一级 > 默认。
 *
 * 优先级：
 *  1) team 自己挂了模板（templateRefId 非空）→ 用 team 的（二级覆盖一级）；
 *  2) 否则父团队（一级）挂了模板 → 用父团队的（一级继承默认以上）；
 *  3) 否则回退 defaultRef（缺省 dlc/default-flow）。
 * 版本缺失时逐级继承（team → parent → default）的版本，保证 templateRefVersion 非空。
 */
export function resolveTeamTemplate(
  team: Pick<Team, 'templateRefId' | 'templateRefVersion'> | undefined,
  parent: Pick<Team, 'templateRefId' | 'templateRefVersion'> | undefined,
  defaultRef: TemplateRef = DEFAULT_TEMPLATE_REF,
): TemplateRef {
  const teamId = team?.templateRefId?.trim();
  if (teamId !== undefined && teamId !== '') {
    return {
      templateRefId: teamId,
      templateRefVersion:
        team?.templateRefVersion?.trim() ||
        parent?.templateRefVersion?.trim() ||
        defaultRef.templateRefVersion,
    };
  }
  const parentId = parent?.templateRefId?.trim();
  if (parentId !== undefined && parentId !== '') {
    return {
      templateRefId: parentId,
      templateRefVersion: parent?.templateRefVersion?.trim() || defaultRef.templateRefVersion,
    };
  }
  return { ...defaultRef };
}
