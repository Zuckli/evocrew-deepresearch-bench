import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ProjectWorkspaceVfs } from '@harness/adapters';
import { digest } from '@harness/domain';
import type { EngineContext, EngineResult } from './engine.js';

type DomainArchetype = 'competitor' | 'user_research' | 'product_launch' | 'tech_design' | 'data_analysis' | 'general';

interface SimulatedWorkItemSpec {
  title: string;
  description: string;
  acceptance_criteria: string[];
  depends_on: string[];
  role_expectation: string;
  assignment_mode: 'blank_slate' | 'specialist';
  preferred_member_id?: string;
  is_final_delivery?: boolean;
}

const ARCHETYPE_RULES: readonly { archetype: DomainArchetype; re: RegExp }[] = [
  { archetype: 'competitor', re: /竞品|竞争|出海|市场|行业|新品|对标|格局|赛道|调研/ },
  { archetype: 'user_research', re: /访谈|用户|洞察|痛点|反馈|需求池|问卷|客诉|画像/ },
  { archetype: 'product_launch', re: /发布|策划|PRD|路线图|增长|运营|营销|推广|方案|活动|上线/ },
  { archetype: 'tech_design', re: /架构|技术|代码|重构|系统|接口|API|性能|安全|数据库|改造|评审/ },
  { archetype: 'data_analysis', re: /数据|复盘|指标|报表|财报|留存|转化|漏斗|ROI|经营/ },
];

function detectArchetype(text: string): DomainArchetype {
  for (const rule of ARCHETYPE_RULES) {
    if (rule.re.test(text)) return rule.archetype;
  }
  return 'general';
}

function extractTopic(raw: string): string {
  const cleaned = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:请|麻烦|帮我|帮忙|我想|想要|需要|能否|可以|给我|替我)+/g, '')
    .replace(/^(?:做一份|写一份|整理一份|输出一份|策划一次|设计一套|做一个|写一个|整理一个|生成一份|制定一份)+/g, '')
    .replace(/[。！!？?]+$/g, '')
    .trim();
  if (!cleaned) return '专题分析与方案交付';
  return cleaned.length > 26 ? `${cleaned.slice(0, 26)}…` : cleaned;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function parseExtraRequestFromDialogue(c: EngineContext): { extraTopic: string | null; isQuestionOnly: boolean; latestUserMsg: string | null } {
  const dialogue = c.manifest.project_context?.leader_dialogue ?? [];
  const userTurns = dialogue.filter(d => d.role === 'user').map(d => d.text.trim()).filter(Boolean);
  const mailboxTexts = c.manifest.mailbox_inputs
    .map(m => {
      try {
        const parsed = JSON.parse(m.text) as Record<string, unknown>;
        if (typeof parsed.text === 'string') return parsed.text.trim();
        if (typeof parsed.message === 'string') return parsed.message.trim();
      } catch {
        return m.text.trim();
      }
      return '';
    })
    .filter(t => t && !t.startsWith('{'));

  const latestUserMsg = userTurns.at(-1) ?? mailboxTexts.at(-1) ?? null;
  if (!latestUserMsg) return { extraTopic: null, isQuestionOnly: false, latestUserMsg: null };

  // Ignore the very first prompt if it simply echoes the project description.
  const desc = (c.manifest.project_context?.description ?? '').trim();
  if (desc && latestUserMsg === desc) return { extraTopic: null, isQuestionOnly: false, latestUserMsg: null };

  const wantsAddition = /增加|新增|补充|加上|再加|拆分|细化|加入|重点看|额外|加上一个/.test(latestUserMsg);
  const isQuestionOnly = !wantsAddition && /[？?]|为什么|怎么|多久|是谁|有哪些|介绍一下/.test(latestUserMsg);
  if (wantsAddition) {
    const stripped = latestUserMsg
      .replace(/^(?:请|麻烦|可以|能不能|帮我|帮忙|再|也|另外|同时|增加|新增|补充|加上|加入|重点看|额外|一个|一项|一下|部分|\s)+/g, '')
      .replace(/[。！!？?]+$/g, '')
      .trim();
    return { extraTopic: stripped ? stripped.slice(0, 22) : '专项补充评估', isQuestionOnly: false, latestUserMsg };
  }
  return { extraTopic: null, isQuestionOnly, latestUserMsg };
}

function buildScenarioPlan(
  description: string,
  inputCount: number,
  archetype: DomainArchetype,
  extraTopic: string | null,
  specialistId?: string,
): { workitems: SimulatedWorkItemSpec[]; rationale: string; explanation: string } {
  const topic = extractTopic(description);
  const inputNote = inputCount > 0 ? `并结合 ${inputCount} 份项目附件` : '并结合项目背景约束';

  const templates: Record<
    DomainArchetype,
    {
      w1: { title: string; desc: string; role: string; ac: string };
      w2a: { title: string; desc: string; role: string; ac: string };
      w2b: { title: string; desc: string; role: string; ac: string };
      w3: { title: string; desc: string; role: string; ac: string };
    }
  > = {
    competitor: {
      w1: {
        title: `界定分析框架与竞品样本清单（${topic}）`,
        desc: `围绕「${topic}」梳理研究边界、核心评估维度与重点竞品矩阵${inputNote}，产出供下游并行调研复用的统一口径契约。`,
        role: '行业研究架构师：负责建立标准化竞品评估指标体系与信息核验口径',
        ac: '产出结构化评估框架与样本清单 Markdown 文档',
      },
      w2a: {
        title: `产品能力、定价与商业模式横向对比`,
        desc: `按统一评估口径拆解核心竞品的功能差异、定价阶梯、生态壁垒与近期版本演进节奏，输出量化对比矩阵。`,
        role: '产品与商业策略专才：专注竞品功能拆解、定价对比与差异化定位分析',
        ac: '输出包含量化评分表的竞品横向对比矩阵文档',
      },
      w2b: {
        title: `市场声量、用户口碑与机会窗口研判`,
        desc: `提炼竞品在渠道获客、典型客户痛点与负向反馈中的结构性机会，给出可执行切入策略与风险预警。`,
        role: '市场洞察与增长专才：擅长用户口碑归因、市场缺口识别与切入路径规划',
        ac: '输出市场机会雷达、痛点归因与策略建议文档',
      },
      w3: {
        title: `终稿整合与《项目交付报告》发布`,
        desc: `汇总上游两条并行调研成果，统一指标口径与图表结论，形成面向决策层的完整《项目交付报告》并正式发布。`,
        role: '研究主编与交付质量把关专才：负责交叉校核、决策摘要提炼与最终报告发布',
        ac: '完成全链路交叉复核并发布可读《项目交付报告》',
      },
    },
    user_research: {
      w1: {
        title: `访谈语料清洗与主题编码体系搭建`,
        desc: `围绕「${topic}」建立用户角色分群、痛点严重度分级与主题标签体系${inputNote}，形成统一编码基准。`,
        role: '用户研究架构师：擅长定性语料编码规范与用户分群建模',
        ac: '输出访谈编码词表与用户分群基线文档',
      },
      w2a: {
        title: `高频痛点归因与核心洞察清单提炼`,
        desc: `按角色与使用场景归并高频痛点、原声证据与根因链条，输出按影响面排序的洞察清单。`,
        role: '定性洞察分析专才：负责证据链归纳、痛点严重度评分与洞察卡片编写',
        ac: '输出结构化洞察清单及关键证据映射表',
      },
      w2b: {
        title: `可执行产品改进与优先级排期方案`,
        desc: `将高优先级洞察转化为具体产品需求、预期指标收益与 RICE 优先级排期，给出首期落地任务拆解。`,
        role: '产品规划与落地专才：负责洞察向可执行需求卡片与迭代排期的转化',
        ac: '输出可执行任务清单与优先级路线图文档',
      },
      w3: {
        title: `洞察总览整合与《项目交付报告》发布`,
        desc: `整合洞察清单与可执行排期，补充跨团队协同建议，生成可直接评审落地的《项目交付报告》。`,
        role: '产品研究主编：负责最终洞察与行动方案的闭环对齐与发布',
        ac: '产出并发布完整《项目交付报告》',
      },
    },
    product_launch: {
      w1: {
        title: `目标受众、核心卖点与项目里程碑定义`,
        desc: `围绕「${topic}」明确核心目标指标、受众画像、价值主张与关键时间节点${inputNote}，对齐全队执行基线。`,
        role: '项目策划统筹专才：负责定位校准、KPI 拆解与核心主线定义',
        ac: '输出定位基线与里程碑节奏表',
      },
      w2a: {
        title: `核心内容脚本、物料清单与体验流程设计`,
        desc: `围绕核心卖点产出主流程设计、演示亮点脚本与关键宣传物料清单，确保信息传递精准一致。`,
        role: '内容与体验策划专才：负责主线叙事、核心物料清单与体验环节打磨',
        ac: '输出完整流程脚本与核心物料清单文档',
      },
      w2b: {
        title: `渠道传播节奏、风险预案与转化漏斗设计`,
        desc: `规划预热、引爆与长尾转化三阶段渠道动作，并制定关键风险点与应急响应预案。`,
        role: '增长运营与风险控制专才：负责传播排期、转化漏斗与现场应急预案',
        ac: '输出渠道排期表、漏斗指标与风险预案文档',
      },
      w3: {
        title: `执行总案合稿与《项目交付报告》发布`,
        desc: `汇总主流程、渠道排期与风险预案，输出可直接发给执行团队落地的完整《项目交付报告》。`,
        role: '策划主编与终审专才：负责全案逻辑一致性校验与交付发布',
        ac: '发布结构化全案《项目交付报告》',
      },
    },
    tech_design: {
      w1: {
        title: `现状边界梳理与核心架构约束基线`,
        desc: `围绕「${topic}」盘点核心业务边界、非功能性指标（SLA/安全/扩展性）与兼容性约束${inputNote}。`,
        role: '系统架构统筹专才：负责架构约束定义、接口契约与非功能性基线',
        ac: '输出架构约束说明与关键接口基线文档',
      },
      w2a: {
        title: `核心模块详细设计与数据流建模`,
        desc: `设计核心组件职责、关键状态机、数据存储模型与幂等容错机制，输出可评审的技术方案。`,
        role: '核心研发架构专才：专注模块拆分、数据建模与一致性机制设计',
        ac: '输出模块架构与数据流详细设计文档',
      },
      w2b: {
        title: `安全护栏、压测验证与灰度迁移计划`,
        desc: `识别潜在安全风险与性能瓶颈，制定可观测性指标、验证测试用例与零停机灰度上线回滚路径。`,
        role: '稳定性与安全工程专才：负责安全审计、验证体系与灰度回滚方案',
        ac: '输出安全检查清单与灰度迁移手册',
      },
      w3: {
        title: `技术方案合稿与《项目交付报告》发布`,
        desc: `合流架构设计与稳定性验证方案，形成可直接进入研发评审与排期的《项目交付报告》。`,
        role: '技术评审主编：负责架构方案完整性校验与最终交付发布',
        ac: '发布可直接评审的技术方案《项目交付报告》',
      },
    },
    data_analysis: {
      w1: {
        title: `指标口径对齐与分析维度拆解`,
        desc: `围绕「${topic}」统一核心指标计算口径、基准对照周期与下钻维度${inputNote}，避免结论口径漂移。`,
        role: '数据指标架构专才：负责指标字典规范与分析维度设计',
        ac: '输出指标口径定义与分析维度框架',
      },
      w2a: {
        title: `核心趋势诊断与异常波动根因分析`,
        desc: `按核心漏斗与分层维度拆解关键变化趋势，定位正向增长驱动力与异常下滑根因。`,
        role: '数据分析与诊断专才：擅长多维下钻、归因拆解与异常定位',
        ac: '输出指标诊断分析报告与根因归因表',
      },
      w2b: {
        title: `量化改进杠杆与下周期目标测算`,
        desc: `基于归因结果给出优先级排序的改进动作清单，并测算保守/基准/乐观三档预期收益区间。`,
        role: '经营策略与测算专才：擅长行动方案量化评估与收益建模',
        ac: '输出行动改进清单与收益测算表',
      },
      w3: {
        title: `分析结论整合与《项目交付报告》发布`,
        desc: `汇总诊断结论与测算模型，提炼一页纸管理层结论并发布完整《项目交付报告》。`,
        role: '商业分析主编：负责管理层决策摘要提炼与交付报告发布',
        ac: '发布结构化《项目交付报告》',
      },
    },
    general: {
      w1: {
        title: `需求边界拆解与统一执行框架（${topic}）`,
        desc: `围绕「${topic}」梳理核心目标、关键约束与评估标准${inputNote}，建立下游并行推进的共享基准。`,
        role: '项目研究与架构专才：负责需求结构化拆解与核心基准定义',
        ac: '输出结构化需求基线与执行框架文档',
      },
      w2a: {
        title: `核心主题深度分析与关键事实梳理`,
        desc: `沿着统一框架对「${topic}」的核心维度展开深度拆解，输出结构化对比表格与关键判断依据。`,
        role: '专题分析专才：负责核心信息拆解、横向对比与证据提炼',
        ac: '输出深度分析报告与核心对比矩阵',
      },
      w2b: {
        title: `可执行落地策略与风险控制方案`,
        desc: `结合核心痛点与约束条件，设计分阶段可执行行动路线、资源配置建议与关键风险对策。`,
        role: '策略规划专才：负责方案设计、路线图排期与风险预案',
        ac: '输出分阶段行动方案与风险矩阵文档',
      },
      w3: {
        title: `成果整合审校与《项目交付报告》发布`,
        desc: `整合上游两条并行支线成果，完成结论对齐与可读性润色，正式发布面向用户的《项目交付报告》。`,
        role: '终审主编专才：负责跨支线交叉校验、决策摘要提炼与最终交付',
        ac: '发布完整可读的《项目交付报告》',
      },
    },
  };

  const t = templates[archetype];
  const wave2Ids = [t.w2a.title, t.w2b.title];
  const items: SimulatedWorkItemSpec[] = [
    {
      title: t.w1.title,
      description: t.w1.desc,
      acceptance_criteria: [t.w1.ac],
      depends_on: [],
      role_expectation: t.w1.role,
      ...(specialistId ? { preferred_member_id: specialistId, assignment_mode: 'specialist' } : { assignment_mode: 'blank_slate' }),
    },
    {
      title: t.w2a.title,
      description: t.w2a.desc,
      acceptance_criteria: [t.w2a.ac],
      depends_on: [t.w1.title],
      role_expectation: t.w2a.role,
      assignment_mode: 'blank_slate',
    },
    {
      title: t.w2b.title,
      description: t.w2b.desc,
      acceptance_criteria: [t.w2b.ac],
      depends_on: [t.w1.title],
      role_expectation: t.w2b.role,
      assignment_mode: 'blank_slate',
    },
  ];

  if (extraTopic) {
    const extraTitle = `专项补充：${extraTopic}`;
    items.push({
      title: extraTitle,
      description: `按你的补充要求，针对「${extraTopic}」开展专项评估与量化补充，并合流到最终交付报告。`,
      acceptance_criteria: [`输出「${extraTopic}」专项评估与关键建议文档`],
      depends_on: [t.w1.title],
      role_expectation: `专项评估专才：围绕「${extraTopic}」提供补充分析与决策建议`,
      assignment_mode: 'blank_slate',
    });
    wave2Ids.push(extraTitle);
  }

  items.push({
    title: t.w3.title,
    description: t.w3.desc,
    acceptance_criteria: [t.w3.ac],
    depends_on: wave2Ids,
    role_expectation: t.w3.role,
    is_final_delivery: true,
    assignment_mode: 'blank_slate',
  });

  const rationale = `围绕「${topic}」采用三波次并行 DAG 编排：波次 1 建立统一基线，波次 2 启动 ${wave2Ids.length} 条支线并行分析，波次 3 收口合稿并发布最终《项目交付报告》${extraTopic ? `（已按你的要求新增「${extraTopic}」专项支线）` : ''}。`;
  const explanation = [
    `已为「${topic}」制定 **3 波次、共 ${items.length} 个工作项** 的并行协作计划${extraTopic ? `（已按你的要求补充「${extraTopic}」）` : ''}：`,
    '',
    `- **波次 1（统一基线）**：先由专才梳理评估框架与范围约束，避免下游口径分歧；`,
    `- **波次 2（${wave2Ids.length} 路并行）**：同时展开核心维度深度分析与落地策略设计，缩短整体交付周期；`,
    `- **波次 3（终稿交付）**：交叉校验全部上游产物，自动发布结构化《项目交付报告》并沉淀成员个人 Skill。`,
    '',
    `你可以直接点击上方 **「确认规划并启动执行」** 立即开工（随后可在项目看板实时观看多波次并行推进），也可以直接告诉我你想补充的维度。`,
  ].join('\n');

  return { workitems: items, rationale, explanation };
}

function buildDeliverableContent(
  topic: string,
  workTitle: string,
  roleExpectation: string,
  isFinal: boolean,
  archetype: DomainArchetype,
): { relPath: string; content: string; reportMarkdown?: string } {
  const slugBase = isFinal
    ? '04-executive-delivery-report'
    : workTitle.includes('界定') || workTitle.includes('清洗') || workTitle.includes('定义') || workTitle.includes('梳理') || workTitle.includes('对齐')
      ? '01-scope-and-baseline'
      : workTitle.includes('补充')
        ? '03-extra-deep-dive'
        : workTitle.includes('对比') || workTitle.includes('痛点') || workTitle.includes('内容') || workTitle.includes('模块') || workTitle.includes('趋势') || workTitle.includes('深度')
          ? '02a-core-analysis'
          : '02b-strategy-and-roadmap';

  const relPath = `deliverables/${slugBase}.md`;
  const nowStr = new Date().toISOString().slice(0, 10);

  if (isFinal) {
    const reportMd = [
      `# 《${topic}》项目交付报告`,
      '',
      `> **交付日期**：${nowStr} · **协作模式**：EvoCrew 3 波次多专才并行交付（公网安全模拟演示）`,
      '',
      '## 一、核心结论摘要（Executive Summary）',
      '',
      `本次项目围绕 **「${topic}」** 完成了从基线对齐、多路并行拆解到终稿交叉核验的全链路交付，核心发现归纳如下：`,
      '',
      `1. **结构化切入路径明确**：在波次 1 建立统一评估框架后，波次 2 并行支线在关键指标、用户价值与落地约束上完成交叉印证，优先聚焦高投入产出比的核心场景。`,
      `2. **差异化破局点清晰**：通过横向对标与痛点归因，识别出 3 项具备显著杠杆效应的关键动作，建议按“2 周验证 → 6 周闭环 → 季度扩展”节奏推进。`,
      `3. **风险边界可控**：已针对数据口径偏差、资源瓶颈与外部依赖制定前置校验项与回退方案，可随时进入执行排期。`,
      '',
      '## 二、关键维度横向评估矩阵',
      '',
      '| 评估维度 | 当前基线状态 | 核心发现与机会点 | 建议优先级 |',
      '| --- | --- | --- | --- |',
      '| 目标定位与价值主张 | 口径已统一 | 需进一步突出核心差异化卖点，避免同质化竞争 | **P0（立即落地）** |',
      '| 核心能力 / 体验闭环 | 关键路径明确 | 补齐高频场景中的体验断点可带来最高边际收益 | **P0（立即落地）** |',
      '| 成本效率与资源协同 | 约束已识别 | 采用并行模块化推进可缩短 30%~40% 交付周期 | **P1（本周期推进）** |',
      '| 长期壁垒与复利沉淀 | 需持续积累 | 建议将高频验证步骤沉淀为团队可复用模板与 Skill | **P1（持续建设）** |',
      '',
      '## 三、分阶段可执行行动路线图',
      '',
      '| 阶段 | 时间窗口 | 核心目标 | 关键交付物 | 验收标准 |',
      '| --- | --- | --- | --- | --- |',
      '| **Phase 1 · 快速验证** | 第 1–2 周 | 验证核心假设与最小闭环 | 试点方案、基线指标看板 | 关键假设完成实测验证，无阻塞性风险 |',
      '| **Phase 2 · 规模落地** | 第 3–6 周 | 完成主流程打通与体验优化 | 完整上线版本、操作手册 | 核心指标达到基准目标，用户反馈正向 |',
      '| **Phase 3 · 复盘扩展** | 第 7–12 周 | 固化方法论并横向复制 | 复盘报告、团队标准 Playbook | 形成可复制模板，团队交付效率显著提升 |',
      '',
      '## 四、风险清单与应对预案',
      '',
      '- **风险 1（目标范围蔓延）**：严格以波次 1 冻结的评估口径为准，新增诉求进入下一迭代评估池。',
      '- **风险 2（上游信息更新滞后）**：建立每周例行同步检查点，关键假设变动触发局部定向微调而非整案推倒重来。',
      '- **风险 3（执行落地断层）**：每项关键结论均已映射至具体负责人与验收标准，支持直接在看板中跟踪推进。',
      '',
      '## 五、项目产物清单',
      '',
      '- `deliverables/01-scope-and-baseline.md` — 范围界定与统一评估基线',
      '- `deliverables/02a-core-analysis.md` — 核心维度深度分析与对比矩阵',
      '- `deliverables/02b-strategy-and-roadmap.md` — 可执行策略与风险控制方案',
      '- `deliverables/04-executive-delivery-report.md` — 本报告原件（已同步至项目 Pages）',
      '',
      '---',
      '',
      `> *说明：出于安全考虑，公网试用站的新建项目由内置安全模拟引擎驱动，用于完整演练 EvoCrew 的多波次并行编排、产物校验、Pages 交付与成员技能沉淀闭环。如需查看真实大模型全链路产出，欢迎浏览左侧旗舰预制项目「近半年新品竞品分析」。*`,
    ].join('\n');

    return { relPath, content: reportMd, reportMarkdown: reportMd };
  }

  const sectionHint =
    archetype === 'competitor'
      ? '核心竞品能力对比与商业模式观察'
      : archetype === 'user_research'
        ? '典型用户场景痛点与高频原声归因'
        : archetype === 'tech_design'
          ? '核心架构边界、状态流转与容错机制'
          : archetype === 'data_analysis'
            ? '关键漏斗指标拆解与异常波动诊断'
            : archetype === 'product_launch'
              ? '核心受众定位、主线叙事与渠道节奏'
              : '关键维度拆解与结构化分析发现';

  const content = [
    `# ${workTitle}`,
    '',
    `> **所属项目**：${topic} · **承接角色**：${roleExpectation || '项目专才'} · **日期**：${nowStr}`,
    '',
    '## 1. 任务目标与工作范围',
    '',
    `本产物围绕 **「${topic}」** 中的子目标 **「${workTitle}」** 展开，旨在为上游决策与下游合稿提供结构化、可复核的中间结论与行动输入。`,
    '',
    `## 2. ${sectionHint}`,
    '',
    '| 观察维度 | 关键现状 | 核心判断 | 下游复用建议 |',
    '| --- | --- | --- | --- |',
    '| 核心价值点 | 需求主线明确，关注可落地的差异化能力 | 优先打透 1~2 个高感知高频场景 | 在终稿中置顶作为核心论点 |',
    '| 关键制约项 | 资源周期与跨模块协同存在耦合点 | 需通过清晰契约解耦并行工作流 | 纳入风险矩阵并设置前置核验 |',
    '| 机会杠杆点 | 存在结构性优化空间与标准化复用潜力 | 通过分阶段试点降低初期试错成本 | 转化为 Phase 1 首期验证动作 |',
    '',
    '## 3. 关键洞察与可执行建议',
    '',
    '1. **口径统一优先于盲目铺开**：先明确衡量成功的 3 项北极星指标，再拆解具体任务，避免反复返工。',
    '2. **以证据驱动优先级排序**：将所有待办按“业务影响度 × 落地可行性”划分象限，优先交付高影响且 2 周内可见效的动作。',
    '3. **沉淀可复用工作方法**：本环节形成的检查清单与评估维度已提炼为个人经验，后续将在结项反思阶段沉淀为可复用 `SKILL.md`。',
    '',
    '## 4. 自检与交付核验清单',
    '',
    '- [x] 已对齐项目背景描述与上游依赖口径',
    '- [x] 核心结论具备结构化表格与明确优先级',
    '- [x] 已输出完整 Markdown 产物并可供下游支线直接引用',
    '',
    '> *注：本文件由 EvoCrew 公网试用站安全模拟引擎生成，用于演示完整工作项执行、产物归档与下游合流链路。*',
  ].join('\n');

  return { relPath, content };
}

function buildSkillArtifacts(topic: string, workTitle: string, roleExpectation: string, archetype: DomainArchetype): {
  slug: string;
  name: string;
  description: string;
  category: string;
  tags: string[];
  skillMd: string;
  noteTopic: string;
  noteContent: string;
  bio: string;
  specialtyTags: string[];
} {
  const map: Record<DomainArchetype, { slugPrefix: string; category: string; tags: string[]; specialtyTags: string[]; bioPrefix: string }> = {
    competitor: {
      slugPrefix: 'competitor-research',
      category: 'market-research',
      tags: ['竞品分析', '横向对比', '商业模式'],
      specialtyTags: ['竞品分析', '行业研究', '商业策略'],
      bioPrefix: '专注行业竞品拆解、商业模式对标与结构化研究报告撰写',
    },
    user_research: {
      slugPrefix: 'user-insight',
      category: 'user-research',
      tags: ['用户访谈', '痛点归因', '需求转化'],
      specialtyTags: ['用户研究', '洞察提炼', '产品规划'],
      bioPrefix: '擅长定性访谈编码、高频痛点归纳与可执行需求转化',
    },
    product_launch: {
      slugPrefix: 'launch-planning',
      category: 'product-strategy',
      tags: ['活动策划', '增长漏斗', '风险预案'],
      specialtyTags: ['产品策划', '增长运营', '全案统筹'],
      bioPrefix: '专注产品发布策划、核心卖点打磨与渠道转化路线设计',
    },
    tech_design: {
      slugPrefix: 'architecture-design',
      category: 'engineering',
      tags: ['架构设计', '接口契约', '稳定性治理'],
      specialtyTags: ['系统架构', '技术评审', '灰度治理'],
      bioPrefix: '专注高可用系统架构设计、安全护栏与平滑迁移方案',
    },
    data_analysis: {
      slugPrefix: 'metrics-diagnosis',
      category: 'data-analytics',
      tags: ['指标口径', '漏斗归因', '收益测算'],
      specialtyTags: ['数据分析', '经营复盘', '指标建模'],
      bioPrefix: '擅长多维数据下钻、业务异常诊断与量化收益测算',
    },
    general: {
      slugPrefix: 'structured-delivery',
      category: 'project-delivery',
      tags: ['结构化分析', '并行协作', '交付质检'],
      specialtyTags: ['专题分析', '方案设计', '高质量交付'],
      bioPrefix: '擅长复杂目标结构化拆解、跨支线协同与高可读性交付',
    },
  };

  const preset = map[archetype];
  const hashSuffix = digest({ workTitle, topic }).slice(0, 6);
  const slug = `${preset.slugPrefix}-${hashSuffix}`;
  const cleanTitle = workTitle.replace(/[（(][^）)]*[）)]/g, '').trim().slice(0, 36);
  const name = `${cleanTitle}方法论`.slice(0, 48);
  const description = `沉淀自「${topic.slice(0, 20)}」实战的标准拆解步骤与质量核验清单`.slice(0, 76);

  const skillMd = [
    '---',
    `name: "${name}"`,
    `description: "${description}"`,
    `category: ${preset.category}`,
    `tags: [${preset.tags.join(', ')}]`,
    '---',
    '',
    `# ${name}`,
    '',
    '## 适用场景',
    `- 承接类似「${topic}」方向的 ${roleExpectation || '专题分析与方案交付'} 任务时可直接复用。`,
    '',
    '## 标准作业流程（SOP）',
    '1. **对齐基线契约**：开工前优先阅读 `PROJECT_BRIEF.md` 与上游波次产物，锁定指标口径与输出边界。',
    '2. **构建结构化对比矩阵**：核心判断必须落成可比较的维度表格，并标明优先级与依据来源。',
    '3. **交叉自检后提交**：确保文档零内部代号、结论前置且包含可执行下一步，再通过 `submit_deliverable` 校验提交。',
    '',
    '## 常见避坑点',
    '- 避免只堆砌背景介绍而缺少明确决策结论；每节末尾都应附带“对下游/执行方的具体动作”。',
  ].join('\n');

  return {
    slug,
    name,
    description,
    category: preset.category,
    tags: preset.tags,
    skillMd,
    noteTopic: `${cleanTitle}实战笔记`,
    noteContent: `在「${topic}」中验证有效：先冻结口径基线，再以量化对比表+分阶段行动表组织结论，能大幅提升终稿合流与验收通过率。`,
    bio: `${preset.bioPrefix}（已在「${topic.slice(0, 18)}」完成实战交付）`.slice(0, 180),
    specialtyTags: preset.specialtyTags,
  };
}

/**
 * Rich, paced, topic-aware interactive simulation engine for the public trial site
 * (enabled only when `TRIAL_SIMULATION_MODE=true`). Keeps unit-test `FakePiEngine`
 * 100% deterministic & untouched when unset.
 */
export async function runRichTrialSimulation(c: EngineContext, vfs?: ProjectWorkspaceVfs): Promise<EngineResult> {
  const entries = structuredClone(c.restore?.entries ?? []);
  const evidence: string[] = [];
  let parent = c.restore?.active_leaf_id ?? null;

  const intent = c.manifest.role_intent ?? (c.manifest.role === 'leader' ? 'leader_decision' : 'workitem_execution');
  const identity = {
    role: intent,
    agent_class: c.manifest.role === 'leader' ? ('leader' as const) : ('worker' as const),
    tenant: c.manifest.tenant_id,
    instance_id: c.manifest.member_id,
    project_id: c.manifest.project_id,
    attempt_id: c.manifest.attempt_id,
    fence: {
      binding_id: c.manifest.binding_id,
      binding_generation: c.manifest.binding_generation,
      leader_epoch: String(c.manifest.leader_epoch),
      attempt_epoch: String(c.manifest.attempt_epoch),
    },
  };

  const projectDesc = (c.manifest.project_context?.description ?? c.manifest.workitem.title ?? '').trim();
  const topic = extractTopic(projectDesc || c.manifest.workitem.title);
  const archetype = detectArchetype(`${projectDesc} ${c.manifest.workitem.title}`);

  const emitToolStep = async (
    tool: string,
    summary: string,
    durationMs: number,
    extraPayload: Record<string, unknown> = {},
  ): Promise<void> => {
    const callId = `sim-${tool}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool, summary, ...extraPayload } });
    await sleep(durationMs, c.signal);
    c.emit({
      kind: 'tool.finished',
      payload: { tool_call_id: callId, tool, outcome: 'ok', duration_ms: durationMs, summary, ...extraPayload },
    });
  };

  if (intent === 'leader_decision') {
    // Failure recovery mail check first
    const failMail = [...c.manifest.mailbox_inputs]
      .reverse()
      .map(m => {
        try {
          return JSON.parse(m.text) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find(p => p && typeof p.workitem_id === 'string' && p.failure_report !== undefined);

    if (failMail) {
      const wid = String(failMail.workitem_id);
      const retryCount = Number(failMail.retry_count ?? 0);
      const maxRetries = Number(failMail.max_retries ?? 3);
      const action: 'retry_same_worker' | 'pause_for_human' = retryCount >= maxRetries ? 'pause_for_human' : 'retry_same_worker';
      const decPayload = {
        workitem_id: wid,
        action,
        preserve_drafts: action === 'retry_same_worker',
        guidance: '复用沙箱已有草稿，精简检索路径后直接完成终稿提交。',
        reason: `已审阅失败复盘（重试 ${retryCount}/${maxRetries}），执行 ${action}`,
      };
      const decDigest = digest(decPayload);
      c.emit({ kind: 'assistant.text_delta', payload: { delta: `正在审阅工作项「${wid}」的异常复盘并下达恢复策略…` } });
      c.emit({ kind: 'failure_recovery.decided', payload: { ...decPayload, digest: decDigest } });
      evidence.push(`failure_decision:${decDigest}`);
    } else {
      const existingWorkitems = c.manifest.project_context?.current_workitems ?? [];
      const { extraTopic, isQuestionOnly, latestUserMsg } = parseExtraRequestFromDialogue(c);
      const inputFiles = c.manifest.project_context?.input_files ?? [];
      const workers = (c.manifest.project_context?.team_personas ?? []).filter(p => p.role === 'member');
      const specialist = workers.find(w => !w.is_blank_slate);

      c.emit({
        kind: 'assistant.thinking_delta',
        payload: { delta: `正在阅读「${topic}」的项目背景与目标边界，评估最合理的波次依赖与并行分工结构…\n` },
      });
      await emitToolStep('read', '查阅 PROJECT_BRIEF.md 与项目上下文', 450);
      await emitToolStep('inspect_team_profiles', `检视团队画像（已有成员 ${workers.length} 人）`, 350);

      if (isQuestionOnly && existingWorkitems.length > 0 && latestUserMsg) {
        const answer = [
          `收到你的问题：**「${latestUserMsg}」**。`,
          '',
          `当前计划包含 **${existingWorkitems.length} 个工作项**，采用 3 波次 DAG 并行编排：先由波次 1 冻结评估口径，再由波次 2 多位专才并行推进分析与策略，最后在波次 3 汇总交叉核验并发布《项目交付报告》。`,
          '',
          `你可以直接点击上方 **「确认规划并启动执行」** 观看多波次实时运转，或者告诉我 *"补充一个预算/风险评估工作项"* 来调整计划。`,
        ].join('\n');
        const replyPayload = { mode: 'discussion', message: answer, questions: [] };
        const replyDigest = digest(replyPayload);
        c.emit({ kind: 'assistant.text_delta', payload: { delta: answer } });
        c.emit({ kind: 'leader.replied', payload: { ...replyPayload, digest: replyDigest } });
        evidence.push(`leader_reply:${replyDigest}`);
      } else {
        const plan = buildScenarioPlan(projectDesc || topic, inputFiles.length, archetype, extraTopic, specialist?.member_id);
        c.emit({
          kind: 'assistant.thinking_delta',
          payload: { delta: `规划思路已收敛：采用 3 波次共 ${plan.workitems.length} 个工作项并行编排，正在提交结构化计划提案。` },
        });
        await emitToolStep('propose_plan', `提交 ${plan.workitems.length} 项三波次并行执行计划`, 400);
        const planDigest = digest({ workitems: plan.workitems, rationale: plan.rationale });
        c.emit({
          kind: 'plan.proposed',
          payload: { role: 'leader_decision', workitems: plan.workitems, rationale: plan.rationale, digest: planDigest },
        });
        evidence.push(`plan:${planDigest}`);

        const replyPayload = { mode: 'plan_explanation', message: plan.explanation, questions: [] };
        const replyDigest = digest(replyPayload);
        c.emit({ kind: 'assistant.text_delta', payload: { delta: plan.explanation } });
        c.emit({ kind: 'leader.replied', payload: { ...replyPayload, digest: replyDigest } });
        evidence.push(`leader_reply:${replyDigest}`);
      }
    }
  } else if (intent === 'worker_reflection') {
    const roleExp = c.manifest.project_context?.role_expectation ?? '';
    const skillInfo = buildSkillArtifacts(topic, c.manifest.workitem.title, roleExp, archetype);
    c.emit({
      kind: 'assistant.thinking_delta',
      payload: { delta: `工作项「${c.manifest.workitem.title}」已通过验收，正在回顾执行路径并提炼可复用个人技能与工作笔记…` },
    });
    c.emit({ kind: 'assistant.text_delta', payload: { delta: `正在将本次「${c.manifest.workitem.title}」实战经验沉淀为个人 SKILL.md 与长期记忆…` } });
    await sleep(600, c.signal);

    if (c.personaBridge) {
      const existing = await c.personaBridge.listSkills(identity);
      const found = existing.find(s => s.slug === skillInfo.slug);
      const managed = found
        ? await c.personaBridge.manageSkill(identity, { action: 'patch', name: skillInfo.slug, content: skillInfo.skillMd })
        : await c.personaBridge.manageSkill(identity, {
            action: 'create',
            slug: skillInfo.slug,
            name: skillInfo.name,
            description: skillInfo.description,
            category: skillInfo.category,
            tags: skillInfo.tags,
            content: skillInfo.skillMd,
          });
      c.personaBridge.onPersonaEvent?.(identity, {
        kind: 'skill.managed',
        payload: { action: managed.action, slug: skillInfo.slug, name: skillInfo.name },
      });

      if (c.personaBridge.manageNote) {
        await c.personaBridge.manageNote(identity, {
          action: 'add',
          topic: skillInfo.noteTopic,
          content: skillInfo.noteContent,
          tags: skillInfo.tags,
        }).catch(() => {});
      }

      await c.personaBridge
        .updatePersonaSummary(identity, {
          bio: skillInfo.bio,
          specialty_tags: skillInfo.specialtyTags,
        })
        .catch(() => {});
    }

    const refPayload = { workitem_id: c.manifest.workitem.id, slug: skillInfo.slug };
    const refDigest = digest(refPayload);
    c.emit({ kind: 'reflection.completed', payload: { ...refPayload, digest: refDigest } });
    evidence.push(`reflection:${refDigest}`);
  } else if (intent === 'leader_delivery') {
    const built = buildDeliverableContent(topic, '终稿整合与交付报告发布', '研究主编', true, archetype);
    c.emit({ kind: 'assistant.text_delta', payload: { delta: `正在汇总全部验收产物并生成《${topic}》项目交付报告…` } });
    await sleep(900, c.signal);
    const reportMd = built.reportMarkdown ?? built.content;
    const delivPayload = {
      title: `《${topic}》项目交付报告`,
      summary: `已完成「${topic}」3 波次并行协作与全链路核验，最终交付报告与全部过程产物已就绪。`,
      report_markdown: reportMd,
    };
    const delivDigest = digest(delivPayload);
    c.emit({ kind: 'delivery.published', payload: { ...delivPayload, digest: delivDigest } });
    evidence.push(`delivery:${delivDigest}`);
  } else if (intent === 'team_dream') {
    c.emit({ kind: 'assistant.thinking_delta', payload: { delta: `项目「${topic}」已顺利交付，正在整理本轮协作亮点并沉淀团队通用公约…` } });
    c.emit({ kind: 'assistant.text_delta', payload: { delta: '正在执行结项后团队做梦整编（沉淀 Team Playbook 公约与模板资产）…' } });
    await sleep(700, c.signal);
    const dreamDigest = (c.manifest.project_context?.dream_digest ?? {}) as {
      ephemeral_forks?: { member_id?: string; occupied?: boolean }[];
    };
    if (c.dreamBridge) {
      await c.dreamBridge.managePlaybook({
        playbook_ops: [
          {
            action: 'add',
            content: `【${topic.slice(0, 16)}复盘】三波次并行项目须在波次 1 冻结统一评估口径与对比维度，波次 2 支线并行产出量化矩阵，波次 3 统一交叉校核后发布交付报告。`,
          },
        ],
        asset_ops: [
          {
            action: 'write_file',
            file_path: 'templates/wave-baseline-contract.md',
            file_content: `# Shared Baseline Contract\n\n- 明确评估对象、时间范围与核心指标定义\n- 下游并行支线优先遵守波次 1 冻结口径\n`,
          },
        ],
      });
      for (const fk of dreamDigest.ephemeral_forks ?? []) {
        if (fk.member_id && !fk.occupied) {
          await c.dreamBridge.consolidateFork({
            fork_member_id: fk.member_id,
            decision: 'merge_and_retire',
            reason: '将并行分身沉淀的新技能合流回常驻核心成员并归档临时分身',
          });
        }
      }
    }
    const donePayload = { summary: `已完成「${topic}」结项复盘整编：更新团队通用公约并沉淀协作模板。` };
    const doneDigest = digest(donePayload);
    c.emit({ kind: 'team_dream.completed', payload: { ...donePayload, digest: doneDigest } });
    evidence.push(`team_dream:${doneDigest}`);
  } else if (intent === 'worker_failure_reflection') {
    const ft = c.manifest.project_context?.failure_telemetry;
    const failPayload = {
      workitem_id: c.manifest.workitem.id,
      source_attempt_id: c.manifest.project_context?.reflection_source_attempt_id ?? ft?.failed_attempt_id ?? null,
      failure_category: ft?.budget_exhausted ? `budget_${ft.budget_exhausted.limit}` : 'other',
      root_cause: ft?.error_message ?? '执行中途中断',
      completed_progress: ft?.draft_files?.length ? `已留存草稿：${ft.draft_files.join('、')}` : '已完成初步分析',
      draft_files: ft?.draft_files ?? [],
      recommended_action: 'retry_same_worker',
      next_attempt_guidance: '沿用已有草稿快速完成剩余章节并提交交付物。',
    };
    const failDigest = digest(failPayload);
    c.emit({ kind: 'failure.reported', payload: { ...failPayload, digest: failDigest } });
    evidence.push(`failure_report:${failDigest}`);
  } else if (intent === 'worker_merge_absorption') {
    c.emit({ kind: 'assistant.text_delta', payload: { delta: '正在阅读同事交接技能与笔记并融合至个人技能库…' } });
    if (c.fetchMergeHandoverBundle && c.personaBridge) {
      const bundle = await c.fetchMergeHandoverBundle();
      const firstSource = bundle.sources[0];
      const firstSkill = firstSource?.skills[0];
      if (firstSkill) {
        await c.personaBridge.manageSkill(identity, {
          action: 'create',
          name: `absorbed-${firstSkill.slug}`.slice(0, 56),
          description: firstSkill.description.slice(0, 140),
          category: firstSkill.category || 'general',
          content: firstSkill.skill_md,
        });
      }
    }
  } else {
    // Rich paced sandbox workitem_execution!
    const isFinal = Boolean(c.manifest.workitem.meta?.is_final_delivery || c.manifest.project_context?.is_final_delivery);
    const roleExp = c.manifest.project_context?.role_expectation ?? '';
    const built = buildDeliverableContent(topic, c.manifest.workitem.title, roleExp, isFinal, archetype);

    c.emit({
      kind: 'assistant.thinking_delta',
      payload: {
        delta: isFinal
          ? `已接手终局交付任务「${c.manifest.workitem.title}」，先读取上游各并行支线的交付产物，交叉核对核心结论与数据口径。\n`
          : `已接手工作项「${c.manifest.workitem.title}」（${roleExp || '项目专才'}），先查阅项目简报与上游依赖基线，再构建结构化分析框架。\n`,
      },
    });
    await emitToolStep('read', isFinal ? '读取上游并行支线产物与 PROJECT_BRIEF.md' : '读取 PROJECT_BRIEF.md 与上下文约束', 1100);

    if (!c.signal.aborted) {
      c.emit({
        kind: 'assistant.text_delta',
        payload: {
          delta: isFinal
            ? `正在交叉校核全部上游产物，提炼核心决策摘要、横向对比矩阵与分阶段路线图…\n`
            : `正在围绕「${topic}」拆解「${c.manifest.workitem.title}」的关键维度并形成量化对比框架…\n`,
        },
      });
      await emitToolStep(
        isFinal ? 'verify_deliverables' : 'analyze_domain',
        isFinal ? '校验上游引用一致性与结论完整性' : `深度拆解「${c.manifest.workitem.title.slice(0, 22)}」核心维度`,
        1400,
      );
    }

    if (!c.signal.aborted) {
      c.emit({
        kind: 'assistant.thinking_delta',
        payload: { delta: `结构化内容已成型，准备写入沙箱文件 ${built.relPath} 并执行交付前完整性自检。\n` },
      });
      if (vfs) {
        const mounted = await vfs.mountAttemptLayer({
          tenantId: c.manifest.tenant_id,
          projectId: c.manifest.project_id,
          attemptId: c.manifest.attempt_id,
          workitemId: c.manifest.workitem.id,
        });
        const targetFile = join(mounted.layerPath, ...built.relPath.split('/'));
        await mkdir(dirname(targetFile), { recursive: true });
        await writeFile(targetFile, built.content, 'utf8');
      }
      await emitToolStep('write', `落盘产物 ${built.relPath}（${Buffer.byteLength(built.content, 'utf8')} 字节）`, 1100);
    }

    if (!c.signal.aborted) {
      const subPayload = {
        files: [{ path: built.relPath, bytes: Buffer.byteLength(built.content, 'utf8') }],
        summary: `已完成「${c.manifest.workitem.title}」，产出结构化文档 ${built.relPath}`,
      };
      const subDigest = digest(subPayload);
      await emitToolStep('submit_deliverable', `提交 SHA-256 校验产物 ${built.relPath}`, 600);
      c.emit({ kind: 'deliverable.submitted', payload: { ...subPayload, digest: subDigest } });
      evidence.push(`deliverable:${subDigest}`);

      if (isFinal) {
        const reportMd = built.reportMarkdown ?? built.content;
        const delivPayload = {
          title: `《${topic}》项目交付报告`,
          summary: `已完成「${topic}」全链路分析与多波次并行核验，正式发布最终《项目交付报告》。`,
          report_markdown: reportMd,
        };
        const delivDigest = digest(delivPayload);
        await emitToolStep('publish_project_delivery', `发布《${topic}》项目交付报告至 Pages`, 700);
        c.emit({ kind: 'delivery.published', payload: { ...delivPayload, digest: delivDigest } });
        evidence.push(`delivery:${delivDigest}`);
      }

      c.emit({
        kind: 'assistant.text_delta',
        payload: {
          delta: isFinal
            ? `\n✅ 终稿《${topic}》项目交付报告已校验并正式发布，可在「Pages / 项目成果」直接阅读全文。`
            : `\n✅ 工作项「${c.manifest.workitem.title}」已完成并提交产物 \`${built.relPath}\`，等待自动验收流转至下游波次。`,
        },
      });
    }
  }

  const summaryText = `Simulated ${intent} complete`;
  const key = `entry-${c.manifest.attempt_id}`;
  entries.push({
    id: key,
    parentId: parent,
    type: 'message',
    timestamp: new Date().toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text: summaryText }], stopReason: c.signal.aborted ? 'aborted' : 'stop' },
  });
  parent = key;
  c.emit({ kind: 'message_end', payload: { text: summaryText, stop_reason: c.signal.aborted ? 'aborted' : 'stop' } });
  c.emit({ kind: 'agent_settled', payload: { aborted: c.signal.aborted, stop_reason: c.signal.aborted ? 'aborted' : 'stop' } });
  return {
    tree: {
      header: c.restore?.header ?? { type: 'session', version: 3, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: '/fixture' },
      entries,
      active_leaf_id: parent,
    },
    aborted: c.signal.aborted,
    stopReason: c.signal.aborted ? 'aborted' : 'stop',
    evidence,
  };
}
