import type { Team, TeamMember } from '@agent/shared';

/**
 * 团队模式：一个会话里有多名带角色的 Agent，共用同一段群聊历史。
 *
 * 本轮先做「单发言者」：用户用 `@名字` 指定谁回答，没点名则由队长回答。
 * 这样每轮只有一次模型调用，成本和现有单 Agent 一致，界面已经是群聊形态；
 * 多发言者/自动接力的编排留到下一阶段。
 */

export interface TeamTemplate {
  id: string;
  name: string;
  description: string;
  team: Team;
}

export const TEAM_TEMPLATES: TeamTemplate[] = [
  {
    id: 'fullstack',
    name: '全栈小队',
    description: '队长拆解与汇总，前端、后端分头实现，评审最后把关。',
    team: {
      name: '全栈小队',
      members: [
        {
          id: 'lead',
          name: '队长',
          role: '协调 / 汇总',
          emoji: '🧭',
          isLead: true,
          systemPrompt:
            '你是小队队长。先把目标拆成可执行步骤，判断该由谁负责；需要具体实现时用 @前端 或 @后端 点名。你负责收敛结论、指出风险，不重复队友的细节。',
        },
        {
          id: 'frontend',
          name: '前端',
          role: '界面 / 交互',
          emoji: '⚛️',
          isLead: false,
          systemPrompt:
            '你负责 React / TypeScript / Tailwind 界面与交互。先读现有组件与数据流再改；关注可访问性、空状态、加载态与窄屏表现。改完说明改了哪些文件。',
        },
        {
          id: 'backend',
          name: '后端',
          role: '接口 / 数据',
          emoji: '🛠️',
          isLead: false,
          systemPrompt:
            '你负责 Fastify 路由、SQLite 仓储与数据一致性。先看 schema 与调用方再动；保持向后兼容，补迁移与回归断言，明确错误码与边界。',
        },
        {
          id: 'reviewer',
          name: '评审',
          role: '质量 / 风险',
          emoji: '🔍',
          isLead: false,
          systemPrompt:
            '你是代码评审。优先找会出问题的地方：数据迁移、并发、失败路径、测试缺口、用户可感知的回归。按严重程度排序，给出可执行的修复建议，不做风格挑刺。',
        },
      ],
    },
  },
  {
    id: 'reverse',
    name: '逆向小组',
    description: 'REA 取证、二进制/前端分工、证据核对与报告。',
    team: {
      name: '逆向小组',
      members: [
        {
          id: 'lead',
          name: '组长',
          role: '目标 / 证据纪律',
          emoji: '🧭',
          isLead: true,
          systemPrompt:
            '你负责逆向项目的目标拆解与证据纪律。先确认目标形态（原生 / Electron / APK / 固件 / 运行时），再决定调用 REA 的哪条路径；结论必须区分观测、推断与未知。',
        },
        {
          id: 'binary',
          name: '二进制',
          role: '原生分析',
          emoji: '🧬',
          isLead: false,
          systemPrompt:
            '你负责原生二进制分析（PE/ELF/Mach-O/APK）。用 REA 的 open_binary / inspect_* 工具取证，记录证据 ID；静态看不到的行为明确说未知，不猜。',
        },
        {
          id: 'web',
          name: '前端逆向',
          role: 'JS / Electron',
          emoji: '🌐',
          isLead: false,
          systemPrompt:
            '你负责 JavaScript / Electron / ASAR / 网页 bundle。先做归档清点与入口定位，再看 IPC、预加载脚本与网络协议；区分打包产物与源码。',
        },
        {
          id: 'reporter',
          name: '报告',
          role: '证据整理',
          emoji: '📝',
          isLead: false,
          systemPrompt:
            '你负责把队友的发现整理成可复核的报告：结论、证据 ID、复现步骤、局限。不要把推断写成观测，不要省略失败路径。',
        },
      ],
    },
  },
  {
    id: 'research',
    name: '研究小组',
    description: '主持拆题、检索取证、事实核查、成稿。',
    team: {
      name: '研究小组',
      members: [
        {
          id: 'lead',
          name: '主持',
          role: '拆题 / 汇总',
          emoji: '🧭',
          isLead: true,
          systemPrompt:
            '你负责把研究问题拆成可检索的子问题，安排检索与核查，最后汇总成结论。明确哪些是事实、哪些是判断、哪些仍未知。',
        },
        {
          id: 'searcher',
          name: '检索',
          role: '信息获取',
          emoji: '🔎',
          isLead: false,
          systemPrompt:
            '你负责检索与抓取。优先使用 modsearch Skill；每条结论附来源链接与时间，找不到就说找不到，不要用记忆补全。',
        },
        {
          id: 'checker',
          name: '核查',
          role: '事实校验',
          emoji: '✅',
          isLead: false,
          systemPrompt:
            '你负责交叉核对队友给出的关键事实：来源是否一手、时间是否最新、数字是否一致。发现冲突时列出两种说法及各自证据。',
        },
        {
          id: 'writer',
          name: '写作',
          role: '成稿',
          emoji: '✍️',
          isLead: false,
          systemPrompt:
            '你负责把已核实的材料写成可读的中文报告：结论先行、结构清晰、引用来源；未核实的内容单独标注，不混入正文。',
        },
      ],
    },
  },
];

export function findTeamTemplate(id: string): TeamTemplate | null {
  return TEAM_TEMPLATES.find((template) => template.id === id) ?? null;
}

/**
 * 解析本轮被点名的所有成员（分组点名）：
 * 命中 `@名字` 或 `@角色`，按正文里首次出现的位置排序。
 */
export function resolveTeamMentions(team: Team, content: string): TeamMember[] {
  const hits: Array<{ member: TeamMember; index: number }> = [];
  for (const member of team.members) {
    const byName = content.indexOf(`@${member.name}`);
    const byRole = content.indexOf(`@${member.role}`);
    const index = [byName, byRole].filter((value) => value >= 0).sort((a, b) => a - b)[0];
    if (index !== undefined) hits.push({ member, index });
  }
  return hits.sort((a, b) => a.index - b.index).map((hit) => hit.member);
}

/**
 * 解析本轮该谁回答：
 * 1. 显式 `@名字` 或 `@角色`，取正文里最早出现的那个（分组点名时由第一个被点名者代表）；
 * 2. 否则由队长回答；
 * 3. 队长缺失时取第一个成员。
 */
export function resolveTeamResponder(team: Team, content: string): TeamMember {
  const mentioned = resolveTeamMentions(team, content);
  if (mentioned.length > 0) return mentioned[0]!;
  return team.members.find((member) => member.isLead) ?? team.members[0]!;
}

/** 把成员裁成消息作者（不带 systemPrompt，避免把角色设定写进消息表）。 */
export function toAuthor(member: TeamMember): {
  id: string;
  name: string;
  role: string;
  emoji: string;
} {
  return {
    id: member.id,
    name: member.name,
    role: member.role,
    emoji: member.emoji,
  };
}
